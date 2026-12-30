/**
 * Block Kit for a take proposal (the claim, its kind/weight/holder/page) and for a fact replacement proposal (the old
 * and the newer fact), with Accept / Reject buttons while it is pending; once decided the buttons give way to the
 * decision (who, through what, when). Every outside string is escaped for Slack mrkdwn (&, <, >), so a claim can never form a mention, a link or a broadcast.
 */
import type { FactProposalEventPayload, ProposalEventPayload } from '../types.ts';

export const ACCEPT_ACTION = 'gbrain_take_proposal_accept';
export const REJECT_ACTION = 'gbrain_take_proposal_reject';
export const FACT_ACCEPT_ACTION = 'gbrain_fact_proposal_accept';
export const FACT_REJECT_ACTION = 'gbrain_fact_proposal_reject';
const TEXT_MAX = 2800;

export function escapeMrkdwn(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
const clip = (value: string, max = TEXT_MAX) => value.length > max ? `${value.slice(0, max - 1)}…` : value;

/** `{slug}` / `{source}` in a page_url template, URL-encoded per path segment; null without a template. */
export function pageUrl(template: string | undefined, proposal: Pick<ProposalEventPayload['proposal'], 'page_slug' | 'source_id'>): string | null {
  if (!template) return null;
  const slug = proposal.page_slug.split('/').map(encodeURIComponent).join('/');
  const url = template.replace(/\{slug\}/g, slug).replace(/\{source\}/g, encodeURIComponent(proposal.source_id));
  return /^https:\/\/[^\s|<>]+$/.test(url) ? url : null;
}

export interface RenderOpts { sink: string; interactive: boolean; pageUrlTemplate?: string }

export function renderProposalMessage(proposal: ProposalEventPayload['proposal'], opts: RenderOpts): { text: string; blocks: unknown[] } {
  const url = pageUrl(opts.pageUrlTemplate, proposal);
  const page = url ? `<${url}|${escapeMrkdwn(proposal.page_slug)}>` : `\`${escapeMrkdwn(proposal.page_slug)}\``;
  const weight = Number(proposal.weight).toFixed(2);
  const facts = [proposal.kind, `weight ${weight}`, `holder \`${escapeMrkdwn(proposal.holder)}\``,
    ...(proposal.domain ? [escapeMrkdwn(proposal.domain)] : []), `source \`${escapeMrkdwn(proposal.source_id)}\``];
  const blocks: unknown[] = [
    { type: 'section', text: { type: 'mrkdwn', text: `*Take proposal #${proposal.id}* on ${page}` } },
    { type: 'section', text: { type: 'mrkdwn', text: clip(`>${escapeMrkdwn(proposal.claim).replace(/\n/g, '\n>')}`) } },
    { type: 'context', elements: [{ type: 'mrkdwn', text: facts.join(' · ') }] },
  ];
  if (proposal.status === 'pending') {
    if (opts.interactive) {
      blocks.push({ type: 'actions', block_id: `gbrain_tp_${proposal.id}`, elements: [
        { type: 'button', action_id: ACCEPT_ACTION, style: 'primary', text: { type: 'plain_text', text: 'Accept' }, value: `${opts.sink}:${proposal.id}` },
        { type: 'button', action_id: REJECT_ACTION, style: 'danger', text: { type: 'plain_text', text: 'Reject' }, value: `${opts.sink}:${proposal.id}` },
      ] });
    } else {
      blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `Review with \`takes_proposal_accept\` / \`takes_proposal_reject\` (id ${proposal.id}).` }] });
    }
  } else {
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: decisionLine(proposal) }] });
  }
  const text = clip(`Take proposal #${proposal.id} (${proposal.kind}, weight ${weight}) on ${proposal.page_slug}: ${proposal.claim}`, 3000);
  return { text, blocks };
}

const FACT_STATUS_LINE: Readonly<Record<string, string>> = {
  accepted: ':white_check_mark: *Accepted*: the old fact is marked outdated', rejected: ':x: *Rejected*: both facts stay',
  stale: '*No longer applies*: a fact changed since; nothing was replaced', undone: ':leftwards_arrow_with_hook: *Undone*: the old fact is current again',
};

/** One fact replacement: the old fact, the newer one, and Accept / Reject while it is pending. `hidden` withholds both texts (a fact stopped being shareable). */
export function renderFactProposalMessage(proposal: FactProposalEventPayload['fact_proposal'], opts: RenderOpts & { hidden?: boolean }): { text: string; blocks: unknown[] } {
  const url = proposal.page_slug ? pageUrl(opts.pageUrlTemplate, proposal) : null;
  const page = !proposal.page_slug ? '' : ` on ${url ? `<${url}|${escapeMrkdwn(proposal.page_slug)}>` : `\`${escapeMrkdwn(proposal.page_slug)}\``}`;
  const quote = (label: string, fact: { id: number; text: string | null; date: string | null }) => ({ type: 'section', text: { type: 'mrkdwn',
    text: clip(`*${label}*${fact.date ? ` (${fact.date})` : ''}\n>${escapeMrkdwn(opts.hidden ? '(no longer shared)' : fact.text ?? '(fact missing)').replace(/\n/g, '\n>')}`) } });
  const blocks: unknown[] = [
    { type: 'section', text: { type: 'mrkdwn', text: `*Outdated fact? #${proposal.id}*${page}` } },
    quote('Old fact', proposal.old_fact),
    quote('Newer fact', proposal.new_fact),
  ];
  if (proposal.status !== 'pending') {
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `${FACT_STATUS_LINE[proposal.status] ?? `*${escapeMrkdwn(proposal.status)}*`}${decidedBy(proposal)}` }] });
  } else {
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `Accept marks the old fact as outdated. Reject keeps both. Model confidence ${Math.round(proposal.p_supersede * 100)}%.` }] });
    if (opts.interactive) blocks.push({ type: 'actions', block_id: `gbrain_fp_${proposal.id}`, elements: [
      { type: 'button', action_id: FACT_ACCEPT_ACTION, style: 'primary', text: { type: 'plain_text', text: 'Accept' }, value: `${opts.sink}:${proposal.id}` },
      { type: 'button', action_id: FACT_REJECT_ACTION, style: 'danger', text: { type: 'plain_text', text: 'Reject' }, value: `${opts.sink}:${proposal.id}` },
    ] });
  }
  return { text: clip(`Outdated fact? #${proposal.id}${proposal.page_slug ? ` on ${proposal.page_slug}` : ''}${opts.hidden ? '' : `: ${proposal.old_fact.text ?? '(fact missing)'}`}`, 3000), blocks };
}

function decisionLine(proposal: ProposalEventPayload['proposal']): string {
  const verb = proposal.status === 'accepted' ? ':white_check_mark: *Accepted*' : proposal.status === 'rejected' ? ':x: *Rejected*' : `*${escapeMrkdwn(proposal.status)}*`;
  const row = proposal.status === 'accepted' && proposal.promoted_row_num ? ` → take #${proposal.promoted_row_num}` : '';
  const reason = proposal.status === 'rejected' && proposal.reason ? `: ${escapeMrkdwn(clip(proposal.reason, 500))}` : '';
  return `${verb}${decidedBy(proposal)}${row}${reason}`;
}

function decidedBy(proposal: { acted_by: string | null; acted_via: string | null; acted_at: string | null }): string {
  const who = proposal.acted_by ? ` by ${escapeMrkdwn(proposal.acted_by)}` : '';
  const via = proposal.acted_via ? ` via ${escapeMrkdwn(proposal.acted_via)}` : '';
  const at = proposal.acted_at ? (() => {
    const epoch = Math.floor(Date.parse(proposal.acted_at!) / 1000);
    return Number.isFinite(epoch) ? ` <!date^${epoch}^{date_short_pretty} {time}|${proposal.acted_at}>` : '';
  })() : '';
  return `${who}${via}${at}`;
}
