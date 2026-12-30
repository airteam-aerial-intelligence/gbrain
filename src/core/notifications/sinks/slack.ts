/**
 * The `slack` sink: one message per take proposal in one channel, edited in place when the proposal is decided, with
 * Accept / Reject buttons while it is pending.
 *
 * - take_proposal.created posts the proposal as it is now (chat.postMessage) and records { channel, ts } on the row,
 *   so a re-run or a backfill never posts it twice (the outbox queues each (sink, event, subject) once).
 * - take_proposal.accepted / .rejected edit that message (chat.update) to show the decision; before it is posted
 *   there is nothing to edit (the post, when it happens, already shows the decision).
 * - slack.interaction rows are button clicks the HTTP endpoint verified and queued (notifications/slack-interactions.ts).
 *   The clicker must be in `allowed_users` (Slack ids or emails) when that is set, else a member of the channel; their
 *   email (users.info, users:read.email) becomes the reviewer, and the decision runs through the same
 *   takes_proposal_accept / takes_proposal_reject operations MCP callers use, as `end_user` with agent label
 *   `slack:<sink>`. A refused or already-decided click gets an ephemeral reply.
 * - fact_proposal.* events (a newer fact makes an older one outdated) work the same way; their clicks accept or reject
 *   through facts/proposal-supersede.ts, the write path `gbrain decide proposals` uses. An accept that would let a
 *   less trusted fact replace a more trusted one is refused here: only the owner confirms that, on the brain host.
 *   With `fact_page_channels`, they go to the Slack channel of the fact's page (page-channel.ts), and to `channel` when
 *   the page has none or the app cannot post there. Members of the channel a message was posted in decide it.
 *
 * Token: the Slack connector's bot token (`resolveApiToken('slack', token_env)`: the named variable, else
 * GBRAIN_CONNECTOR_SLACK_TOKEN, else the token saved with `gbrain connectors auth slack --token -`).
 * Bot scopes: chat:write, users:read, users:read.email, channels:read (groups:read for a private channel).
 */
import type { BrainEngine } from '../../engine.ts';
import { resolveApiToken } from '../../connectors/credentials.ts';
import { ConnectorAccessDeniedError, ConnectorAuthError } from '../../connectors/client.ts';
import { slackApi, SlackApiError, SlackChannelUnavailableError, type SlackApi } from '../../slack/client.ts';
import { SLACK_CHANNEL_ID_RE } from '../../slack/source-config.ts';
import { VERSION } from '../../../version.ts';
import { OperationError, type OperationContext } from '../../ops/contract.ts';
import { takeProposalOperations } from '../../ops/take-proposals.ts';
import { ALL_SOURCES } from '../../source-id.ts';
import type { SinkConfig } from '../config.ts';
import { deliveryOf, type OutboxRow } from '../outbox.ts';
import { proposalPayload, readProposalRows } from '../emit.ts';
import { emitFactProposalDecision, factProposalSubject, readFactProposal, type ProposalActor } from '../emit-facts.ts';
import { applyProposalAction, rejectProposal } from '../../facts/proposal-supersede.ts';
import { NonRetryableSinkError, type DeliveryOutcome, type NotificationSink, type SinkContext } from '../types.ts';
import type { FactProposalEventPayload } from '../types.ts';
import { pageSlackChannel } from '../page-channel.ts';
import { renderFactProposalMessage, renderProposalMessage } from './slack-blocks.ts';

export const SLACK_INTERACTION_EVENT = 'slack.interaction';
export const DEFAULT_SIGNING_SECRET_ENV = 'GBRAIN_SLACK_SIGNING_SECRET';

export interface SlackSinkSettings {
  channel: string;
  tokenEnv?: string;
  signingSecretEnv: string;
  interactive: boolean;
  allowedUsers: string[];
  /** Post fact proposals in the Slack channel of the fact's page when it has one. */
  factPageChannels: boolean;
  pageUrl?: string;
}

export function slackSettings(config: SinkConfig): SlackSinkSettings {
  const channel = typeof config.channel === 'string' ? config.channel.trim().toUpperCase() : '';
  if (!SLACK_CHANNEL_ID_RE.test(channel)) throw new NonRetryableSinkError(`slack sink '${config.name}': channel must be a Slack channel id (C… or G…)`);
  const allowed = Array.isArray(config.allowed_users) ? config.allowed_users.filter((u): u is string => typeof u === 'string' && !!u.trim()).map(u => u.trim()) : [];
  return {
    channel,
    ...(typeof config.token_env === 'string' && config.token_env.trim() ? { tokenEnv: config.token_env.trim() } : {}),
    signingSecretEnv: typeof config.signing_secret_env === 'string' && config.signing_secret_env.trim() ? config.signing_secret_env.trim() : DEFAULT_SIGNING_SECRET_ENV,
    interactive: config.interactive !== false,
    allowedUsers: allowed,
    factPageChannels: config.fact_page_channels === true,
    ...(typeof config.page_url === 'string' && config.page_url.trim() ? { pageUrl: config.page_url.trim() } : {}),
  };
}

/** `target` is absent on a take proposal click. */
export interface InteractionPayload { user_id: string; action: 'accept' | 'reject'; target?: 'fact'; proposal_id: number; channel: string; message_ts: string | null }

/** Slack errors that say this channel takes no message from the app, whatever the message is. */
const CLOSED_CHANNEL_ERRORS = new Set(['is_archived', 'restricted_action', 'restricted_action_read_only_channel']);
const channelClosed = (error: unknown) => error instanceof SlackChannelUnavailableError || (error instanceof SlackApiError && CLOSED_CHANNEL_ERRORS.has(error.slackError));

/**
 * True when a click in `channel` may decide the proposal: the sink's channel, or, for a fact proposal, the channel its
 * message was posted in. The recorded delivery decides, so a later change of the page or the config keeps old buttons working.
 */
export async function clickChannelAllowed(engine: BrainEngine, sink: string, sinkChannel: string, click: Pick<InteractionPayload, 'target' | 'proposal_id' | 'channel'>): Promise<boolean> {
  if (click.channel === sinkChannel) return true;
  if (click.target !== 'fact') return false;
  const posted = await deliveryOf(engine, sink, 'fact_proposal.created', factProposalSubject(click.proposal_id));
  return posted?.status === 'delivered' && posted.delivery?.channel === click.channel;
}

const opByName = (name: string) => takeProposalOperations.find(op => op.name === name)!;

export function createSlackSink(config: SinkConfig, deps: { api?: (token: string, ctx: SinkContext) => SlackApi } = {}): NotificationSink {
  const settings = slackSettings(config);
  const token = () => resolveApiToken('slack', settings.tokenEnv)?.token ?? null;
  const apiFor = (ctx: SinkContext): SlackApi => {
    const t = token();
    if (!t) throw new NonRetryableSinkError(`slack sink '${config.name}': no bot token`);
    return deps.api ? deps.api(t, ctx) : slackApi({ token: t, userAgent: `gbrain/${VERSION} (+https://github.com/garrytan/gbrain)`, minDelayMs: 1100,
      ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}) });
  };
  const render = (row: Parameters<typeof proposalPayload>[1]) =>
    renderProposalMessage(proposalPayload('render', row).proposal, { sink: config.name, interactive: settings.interactive, ...(settings.pageUrl ? { pageUrlTemplate: settings.pageUrl } : {}) });
  const fatal = (error: unknown): never => {
    if (error instanceof SlackChannelUnavailableError || error instanceof ConnectorAuthError || error instanceof ConnectorAccessDeniedError) {
      throw new NonRetryableSinkError(error.message);
    }
    throw error;
  };

  async function currentProposal(ctx: SinkContext, subject: string) {
    const id = Number(subject.replace(/^take_proposal:/, ''));
    const [row] = Number.isSafeInteger(id) ? await readProposalRows(ctx.engine, [id]) : [];
    return row ?? null;
  }

  async function postProposal(row: OutboxRow, ctx: SinkContext): Promise<DeliveryOutcome> {
    if (row.delivery?.ts) return { status: 'delivered', delivery: row.delivery };
    const proposal = await currentProposal(ctx, row.subject);
    if (!proposal) return { status: 'skipped', reason: 'proposal no longer exists' };
    const message = render(proposal);
    const posted = await apiFor(ctx).postMessage({ channel: settings.channel, ...message }).catch(fatal);
    return { status: 'delivered', delivery: { channel: posted.channel, ts: posted.ts } };
  }

  async function updateProposal(row: OutboxRow, ctx: SinkContext): Promise<DeliveryOutcome> {
    const posted = await deliveryOf(ctx.engine, config.name, 'take_proposal.created', row.subject);
    const ref = posted?.status === 'delivered' ? posted.delivery : null;
    if (!ref?.channel || !ref?.ts) return { status: 'skipped', reason: 'no posted message to update (the post shows the decision)' };
    const proposal = await currentProposal(ctx, row.subject);
    if (!proposal) return { status: 'skipped', reason: 'proposal no longer exists' };
    await apiFor(ctx).updateMessage(String(ref.channel), String(ref.ts), render(proposal)).catch(fatal);
    return { status: 'delivered', delivery: { channel: ref.channel, ts: ref.ts } };
  }

  const renderFact = (proposal: FactProposalEventPayload['fact_proposal'], hidden: boolean) =>
    renderFactProposalMessage(proposal, { sink: config.name, interactive: settings.interactive, hidden, ...(settings.pageUrl ? { pageUrlTemplate: settings.pageUrl } : {}) });

  async function postFact(proposal: FactProposalEventPayload['fact_proposal'], ctx: SinkContext) {
    const api = apiFor(ctx);
    const message = renderFact(proposal, false);
    const pageChannel = settings.factPageChannels ? await pageSlackChannel(ctx.engine, proposal.page_slug, proposal.source_id) : null;
    if (pageChannel && pageChannel !== settings.channel) {
      try {
        return await api.postMessage({ channel: pageChannel, ...message });
      } catch (error) {
        if (!channelClosed(error)) return fatal(error);
        ctx.log(`[notify] ${config.name}: cannot post in ${pageChannel}, the channel of ${proposal.page_slug}; using ${settings.channel}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return await api.postMessage({ channel: settings.channel, ...message }).catch(fatal);
  }

  async function deliverFactProposal(row: OutboxRow, ctx: SinkContext): Promise<DeliveryOutcome> {
    const created = row.event === 'fact_proposal.created';
    if (created && row.delivery?.ts) return { status: 'delivered', delivery: row.delivery };
    const id = Number(row.subject.replace(/^fact_proposal:/, ''));
    const read = Number.isSafeInteger(id) ? await readFactProposal(ctx.engine, id) : null;
    if (!read) return { status: 'skipped', reason: 'proposal no longer exists' };
    if (created) {
      if (!read.shareable) return { status: 'skipped', reason: 'a fact of this proposal is missing or not world-visible' };
      const posted = await postFact(read.proposal, ctx);
      return { status: 'delivered', delivery: { channel: posted.channel, ts: posted.ts } };
    }
    const posted = await deliveryOf(ctx.engine, config.name, 'fact_proposal.created', row.subject);
    const ref = posted?.status === 'delivered' ? posted.delivery : null;
    if (!ref?.channel || !ref?.ts) return { status: 'skipped', reason: 'no posted message to update (the post shows the decision)' };
    const decided = (row.payload as unknown as Partial<FactProposalEventPayload>).fact_proposal;
    // The stored proposal has no reviewer column: the event carries who decided. It only names the status it was raised for.
    const actor = decided?.status === read.proposal.status ? { acted_by: decided.acted_by, acted_via: decided.acted_via } : {};
    await apiFor(ctx).updateMessage(String(ref.channel), String(ref.ts), renderFact({ ...read.proposal, ...actor }, !read.shareable)).catch(fatal);
    return { status: 'delivered', delivery: { channel: ref.channel, ts: ref.ts } };
  }

  async function decideFactProposal(click: InteractionPayload, email: string, ctx: SinkContext, reply: (text: string, outcome: string) => Promise<DeliveryOutcome>): Promise<DeliveryOutcome> {
    const id = click.proposal_id;
    const actor: ProposalActor = { by: email, via: `slack:${config.name}` };
    // A write that is still committing throws, so the queue retries the click and finds the outcome.
    const result = click.action === 'accept' ? await applyProposalAction(ctx.engine, id, 'accept', ctx.config, undefined, { actor }) : await rejectProposal(ctx.engine, id, actor);
    if (result.status === 'accepted' || result.status === 'rejected') return { status: 'delivered', delivery: { outcome: result.status, reviewer: email } };
    if (result.status === 'stale') return reply(`Nothing was replaced: a fact in proposal #${id} changed since it was suggested.`, 'stale');
    if (result.status === 'not_found') return reply(`Proposal #${id} no longer exists.`, 'not_found');
    if (result.reason === 'confirmation_required') {
      return reply(`Proposal #${id} was not accepted: the old fact is more trusted than the newer one, so the owner has to confirm it on the brain host (\`gbrain decide proposals accept ${id}\`).`, 'confirmation_required');
    }
    if (['accepted', 'rejected', 'stale', 'undone'].includes(result.reason ?? '')) {
      await emitFactProposalDecision(ctx.engine, id, result.reason!);
      return reply(`Proposal #${id} was already ${result.reason}.`, 'already_decided');
    }
    return reply(`Proposal #${id} was not ${click.action}ed: ${result.reason ?? result.status}`, 'refused');
  }

  async function handleInteraction(row: OutboxRow, ctx: SinkContext): Promise<DeliveryOutcome> {
    const click = row.payload as unknown as InteractionPayload;
    const api = apiFor(ctx);
    const reply = async (text: string, outcome: string): Promise<DeliveryOutcome> => {
      await api.postEphemeral(click.channel, click.user_id, text).catch(e => ctx.log(`[notify] ${config.name}: ephemeral reply failed: ${e instanceof Error ? e.message : String(e)}`));
      return { status: 'delivered', delivery: { outcome } };
    };
    if (!await clickChannelAllowed(ctx.engine, config.name, settings.channel, click)) return { status: 'skipped', reason: `click from channel ${click.channel}, where sink '${config.name}' did not post it` };
    const user = await api.userInfo(click.user_id).catch(fatal);
    const allowed = settings.allowedUsers.length > 0
      ? settings.allowedUsers.includes(user.id) || (!!user.email && settings.allowedUsers.map(u => u.toLowerCase()).includes(user.email.toLowerCase()))
      : await api.isChannelMember(click.channel, user.id).catch(fatal);
    if (!allowed || user.deleted || user.bot) return reply(`You can't review proposals from this channel.`, 'refused_not_allowed');
    if (!user.email) return reply(`gbrain could not read your email address from Slack, so it can't record you as the reviewer.`, 'refused_no_email');
    if (click.target === 'fact') return decideFactProposal(click, user.email, ctx, reply);
    const ctxFor: OperationContext = {
      engine: ctx.engine, config: ctx.config, remote: false, dryRun: false, sourceId: ALL_SOURCES,
      logger: { info: ctx.log, warn: ctx.log, error: ctx.log },
      endUser: user.email, agentLabel: `slack:${config.name}`,
    };
    const op = opByName(click.action === 'accept' ? 'takes_proposal_accept' : 'takes_proposal_reject');
    try {
      const result = await op.handler(ctxFor, { id: click.proposal_id }) as { already_decided?: boolean; status?: string; acted_by?: string | null };
      if (result.already_decided) return reply(`Proposal #${click.proposal_id} was already ${result.status}${result.acted_by ? ` by ${result.acted_by}` : ''}.`, 'already_decided');
      return { status: 'delivered', delivery: { outcome: result.status ?? click.action, reviewer: user.email } };
    } catch (error) {
      if (error instanceof OperationError && ['proposal_already_decided', 'not_found', 'invalid_params', 'permission_denied'].includes(error.code)) {
        return reply(`Proposal #${click.proposal_id} was not ${click.action === 'accept' ? 'accepted' : 'rejected'}: ${error.message}`, error.code);
      }
      throw error;
    }
  }

  return {
    name: config.name,
    type: 'slack',
    ready: () => token() ? null : `no Slack bot token (set ${settings.tokenEnv ?? 'GBRAIN_CONNECTOR_SLACK_TOKEN'} or run gbrain connectors auth slack --token -)`,
    async deliver(row, ctx) {
      if (row.event === 'take_proposal.created') return postProposal(row, ctx);
      if (row.event === 'take_proposal.accepted' || row.event === 'take_proposal.rejected') return updateProposal(row, ctx);
      if (row.event.startsWith('fact_proposal.')) return deliverFactProposal(row, ctx);
      if (row.event === SLACK_INTERACTION_EVENT) return handleInteraction(row, ctx);
      return { status: 'skipped', reason: `slack sink does not handle ${row.event}` };
    },
  };
}
