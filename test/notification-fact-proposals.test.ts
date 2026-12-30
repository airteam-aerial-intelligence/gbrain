/**
 * Fact replacement proposals (gbrain decide proposals) on the notification sinks.
 *
 * Protects: a pending proposal posts one message naming both facts, with its own Accept / Reject buttons; a signed
 * member click accepts (the old fact expires, superseded by the new one) or rejects (nothing changes), records the
 * clicker on the message and removes the buttons; a non-member click changes nothing; a decision made in the CLI edits
 * the message; an accept that needs the owner's trust confirmation is refused with the reason; a pair with a private
 * fact is never sent; a sink that lists only take events gets none of this. With fact_page_channels, a pair goes to the
 * channel of its page (or the page above it) and that channel's members decide it, old buttons included after a config
 * change; it goes to the sink's channel when there is no page channel, it was released, or the app cannot post there.
 * Seams: a repo-less PGLite brain with the real outbox, dispatcher, interaction receiver and supersede path; Slack's
 * Web API is a recording fake.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { factFilterMatches, parseSinks, resetSinkConfigCache, NOTIFY_SINKS_KEY, type SinkConfig } from '../src/core/notifications/config.ts';
import { drainOnce } from '../src/core/notifications/dispatcher.ts';
import { emitFactProposalEvent } from '../src/core/notifications/emit-facts.ts';
import { createSlackSink } from '../src/core/notifications/sinks/slack.ts';
import { receiveSlackInteraction } from '../src/core/notifications/slack-interactions.ts';
import { backfillCreated } from '../src/core/notifications/backfill.ts';
import { ACCEPT_ACTION, FACT_ACCEPT_ACTION, FACT_REJECT_ACTION } from '../src/core/notifications/sinks/slack-blocks.ts';
import { applyProposalAction, rejectProposal } from '../src/core/facts/proposal-supersede.ts';
import { setRowTier } from '../src/core/trust/page-handlers.ts';
import { SlackApiError, SlackChannelUnavailableError, type SlackApi } from '../src/core/slack/client.ts';
import { envForFile } from './helpers/with-env.ts';

const SECRET = 'synthetic-signing-secret';
const CHANNEL = 'C0TEST1234';
const CONFIG = { engine: 'pglite', embedding_disabled: true } as never;
const SINK: SinkConfig = { name: 'team', type: 'slack', channel: CHANNEL, filter: { min_weight: 0.99 } };
const TAKES_ONLY: SinkConfig = { name: 'takes', type: 'slack', channel: CHANNEL, events: ['take_proposal.created'] };
const ROUTED: SinkConfig = { ...SINK, fact_page_channels: true };
const PAGE_CHANNEL = 'C0PAGE5678';
const ENTITY = 'projects/fact-example';

envForFile({ GBRAIN_SLACK_SIGNING_SECRET: SECRET, GBRAIN_CONNECTOR_SLACK_TOKEN: 'xoxb-synthetic', GBRAIN_NOTIFY_SINKS: undefined });

interface Call { method: string; args: unknown[] }

describe('notification sinks: fact replacement proposals', () => {
  let engine: PGLiteEngine;
  let calls: Call[] = [];
  let sink: ReturnType<typeof createSlackSink>;
  let posts = 0;
  let pageChannelError: Error | null = null;
  let pair = 0;

  const fake = {
    async postMessage(message: { channel: string }) { if (message.channel === PAGE_CHANNEL && pageChannelError) throw pageChannelError; calls.push({ method: 'postMessage', args: [message] }); posts++; return { channel: message.channel, ts: `1700000000.0000${posts}` }; },
    async updateMessage(...args: unknown[]) { calls.push({ method: 'updateMessage', args }); },
    async postEphemeral(...args: unknown[]) { calls.push({ method: 'postEphemeral', args }); },
    async userInfo(user: string) { return { id: user, email: `${user.slice(2).toLowerCase()}@example.com`, name: user, deleted: false, bot: false }; },
    async isChannelMember(channel: string, user: string) { return user === (channel === CHANNEL ? 'U_ALICE' : 'U_BOB'); },
  } as unknown as SlackApi;

  const drain = () => drainOnce(engine, { config: CONFIG, sinks: [sink], log: () => {} });
  const texts = (method: string) => calls.filter(c => c.method === method).map(c => JSON.stringify(c.args));
  const fact = async (text: string, opts: { visibility?: string; from?: string; entity?: string } = {}) => Number((await engine.executeRaw<{ id: number }>(
    `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, valid_from) VALUES ('default', $1, $2, 'fact', 'test', $3, $4::timestamptz) RETURNING id`,
    [opts.entity ?? ENTITY, text, opts.visibility ?? 'world', opts.from ?? '2026-01-05T00:00:00Z']))[0]!.id);
  const propose = async (newFact: number, oldFact: number) => (await engine.insertDecideProposal({ source_id: 'default', sweep_id: 'test-sweep', pair_index: pair++,
    new_fact_id: newFact, old_fact_id: oldFact, direction: 'new_supersedes_old', p_supersede: 0.8, threshold: 0.6, proposal_floor: 0.6, model_resolved: null }))!;
  const setup = async (opts: { oldVisibility?: string; entity?: string } = {}) => {
    const old = await fact('The launch is planned for <March>.', { from: '2026-01-01T00:00:00Z', visibility: opts.oldVisibility, entity: opts.entity });
    const next = await fact('The launch moved to April.', { entity: opts.entity });
    return { old, next, id: await propose(next, old) };
  };
  const status = async (id: number) => (await engine.getDecideProposal(id))!.status;
  const factRow = async (id: number) => (await engine.executeRaw<{ expired_at: unknown; superseded_by: number | null }>('SELECT expired_at, superseded_by FROM facts WHERE id = $1', [id]))[0]!;
  const click = (user: string, action: string, id: number, channel = CHANNEL) => {
    const body = new URLSearchParams({ payload: JSON.stringify({ type: 'block_actions', user: { id: user }, channel: { id: channel }, container: { message_ts: '1.1' },
      actions: [{ action_id: action, value: `team:${id}`, action_ts: `${Math.random()}` }] }) }).toString();
    const timestamp = String(Math.floor(Date.now() / 1000));
    return receiveSlackInteraction(engine, { body, timestamp, signature: 'v0=' + createHmac('sha256', SECRET).update(`v0:${timestamp}:${body}`).digest('hex') });
  };
  const post = async (id: number) => { await emitFactProposalEvent(engine, 'fact_proposal.created', [id]); await drain(); };

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.setConfig(NOTIFY_SINKS_KEY, JSON.stringify([SINK, TAKES_ONLY]));
    resetSinkConfigCache();
    sink = createSlackSink(SINK, { api: () => fake });
  }, 120_000);
  afterAll(async () => { resetSinkConfigCache(); await disposePersistenceConsumer(engine); await engine.disconnect(); });
  beforeEach(() => { calls = []; });

  test('a pending proposal posts one message with both facts and its own buttons, only to sinks that want it', async () => {
    const { id } = await setup();
    expect(await emitFactProposalEvent(engine, 'fact_proposal.created', [id])).toBe(1);
    expect(await emitFactProposalEvent(engine, 'fact_proposal.created', [id])).toBe(0);
    await drain();
    await drain();
    const [message, ...more] = texts('postMessage');
    expect(more).toEqual([]);
    for (const part of [ENTITY, 'planned for &lt;March&gt;', 'moved to April', '2026-01-01', '2026-01-05', '80%', FACT_ACCEPT_ACTION, FACT_REJECT_ACTION]) expect(message).toContain(part);
    expect(await engine.executeRaw(`SELECT 1 FROM notification_outbox WHERE sink = 'takes'`)).toEqual([]);
  }, 60_000);

  test('a member click accepts: the old fact is superseded and the message shows who did it', async () => {
    const { id, old, next } = await setup();
    await post(id);
    expect(await click('U_ALICE', FACT_ACCEPT_ACTION, id)).toMatchObject({ status: 200, queued: true });
    await drain();
    await drain();
    expect(await status(id)).toBe('accepted');
    const row = await factRow(old);
    expect(row.expired_at).not.toBeNull();
    expect(Number(row.superseded_by)).toBe(next);
    const [update] = texts('updateMessage');
    expect(update).toContain('Accepted');
    expect(update).toContain('alice@example.com');
    expect(update).toContain('slack:team');
    expect(update).not.toContain(FACT_ACCEPT_ACTION);
    calls = [];
    await click('U_ALICE', FACT_REJECT_ACTION, id);
    await drain();
    expect(texts('postEphemeral')[0]).toContain('already accepted');
    expect(await status(id)).toBe('accepted');
  }, 60_000);

  test('a member click rejects and changes no fact; a non-member click changes nothing at all', async () => {
    const { id, old } = await setup();
    await post(id);
    await click('U_MALLORY', FACT_ACCEPT_ACTION, id);
    await drain();
    expect(await status(id)).toBe('pending');
    expect(texts('postEphemeral')[0]).toContain("can't review");
    await click('U_ALICE', FACT_REJECT_ACTION, id);
    await drain();
    await drain();
    expect(await status(id)).toBe('rejected');
    expect((await factRow(old)).expired_at).toBeNull();
    expect(texts('updateMessage')[0]).toContain('Rejected');
  }, 60_000);

  test('decisions made outside Slack edit the message, an undo too', async () => {
    const a = await setup();
    const b = await setup();
    await post(a.id);
    await post(b.id);
    await rejectProposal(engine, a.id);
    expect((await applyProposalAction(engine, b.id, 'accept', CONFIG)).status).toBe('accepted');
    await drain();
    expect((await applyProposalAction(engine, b.id, 'undo', CONFIG)).status).toBe('undone');
    await drain();
    const updates = texts('updateMessage');
    expect(updates.length).toBe(3);
    expect(updates[0]).toContain('Rejected');
    expect(updates[0]).toContain('via cli');
    expect(updates[1]).toContain('Accepted');
    expect(updates[2]).toContain('Undone');
  }, 60_000);

  test('an accept that needs the owner to confirm trust is refused with the reason', async () => {
    const { id, old } = await setup();
    expect(await setRowTier(engine, { table: 'facts', id: old, sourceId: 'default', tier: 'user_confirmed', ceiling: 'user_confirmed' })).toBe(true);
    await post(id);
    await click('U_ALICE', FACT_ACCEPT_ACTION, id);
    await drain();
    expect(await status(id)).toBe('pending');
    expect((await factRow(old)).expired_at).toBeNull();
    expect(texts('postEphemeral')[0]).toContain('owner has to confirm');
  }, 60_000);

  test('a pair with a private fact is never sent, and a fact made private later is withheld from the edit', async () => {
    const hidden = await setup({ oldVisibility: 'private' });
    expect(await emitFactProposalEvent(engine, 'fact_proposal.created', [hidden.id])).toBe(0);
    const { id, old } = await setup();
    await post(id);
    await emitFactProposalEvent(engine, 'fact_proposal.stale', [id]);
    await engine.executeRaw(`UPDATE facts SET visibility = 'private' WHERE id = $1`, [old]);
    await drain();
    const [update] = texts('updateMessage');
    expect(update).toContain('no longer shared');
    expect(update).not.toContain('March');
  }, 60_000);

  test('backfill --facts queues pending pairs once; filters and event names are checked', async () => {
    const { id } = await setup();
    expect((await backfillCreated(engine, { facts: true, ids: [id], dryRun: true }))).toMatchObject({ matched: [id], queued: [] });
    expect((await backfillCreated(engine, { facts: true, ids: [id] })).queued).toEqual([{ sink: 'team', id }]);
    expect((await backfillCreated(engine, { facts: true, ids: [id] })).queued).toEqual([]);
    expect((await backfillCreated(engine, { facts: true, limit: 1, dryRun: true })).matched.length).toBe(1);
    expect(factFilterMatches({ page_prefixes: ['people/'] }, { page_slug: ENTITY, source_id: 'default' })).toBe(false);
    expect(factFilterMatches({ sources: ['default'], min_weight: 1 }, { page_slug: ENTITY, source_id: 'default' })).toBe(true);
    expect(() => parseSinks([{ name: 'x', type: 'slack', events: ['fact_proposal.maybe'] }])).toThrow('unknown event');
  }, 60_000);

  describe('fact_page_channels', () => {
    const useSink = async (config: SinkConfig) => {
      await engine.setConfig(NOTIFY_SINKS_KEY, JSON.stringify([config]));
      resetSinkConfigCache();
      sink = createSlackSink(config, { api: () => fake });
    };
    const page = (slug: string, frontmatter: Record<string, unknown>) =>
      engine.putPage(slug, { type: 'initiative' as never, title: slug, compiled_truth: 'Example.', frontmatter });
    const channels = () => calls.filter(c => c.method === 'postMessage').map(c => (c.args[0] as { channel: string }).channel);

    beforeAll(async () => {
      await drain(); // what the tests above queued
      await useSink(ROUTED);
      await page('projects/routed', { status: 'active', slack_channels: [PAGE_CHANNEL, 'C0SECOND99'] });
      await page('projects/routed/design', {});
      await page('projects/finished', { status: 'done', slack_channels: [PAGE_CHANNEL], slack_released_at: '2026-01-02T00:00:00Z' });
    });
    beforeEach(() => { pageChannelError = null; });

    test('a pair goes to the channel of its page or the page above it, else to the sink channel', async () => {
      for (const [entity, channel] of [['projects/routed', PAGE_CHANNEL], ['projects/routed/design', PAGE_CHANNEL], ['projects/routed-other', CHANNEL], ['projects/finished', CHANNEL], [ENTITY, CHANNEL]] as const) {
        calls = [];
        await post((await setup({ entity })).id);
        expect([entity, channels()]).toEqual([entity, [channel]]);
      }
      calls = [];
      await useSink(SINK);
      await post((await setup({ entity: 'projects/routed' })).id);
      expect(channels()).toEqual([CHANNEL]);
      await useSink(ROUTED);
    }, 60_000);

    test('it falls back to the sink channel only when the page channel is closed to the app', async () => {
      for (const error of [new SlackChannelUnavailableError(PAGE_CHANNEL, 'not_in_channel'), new SlackApiError('chat.postMessage', 'is_archived')]) {
        calls = [];
        pageChannelError = error;
        const { id } = await setup({ entity: 'projects/routed' });
        await post(id);
        expect(channels()).toEqual([CHANNEL]);
        await click('U_ALICE', FACT_REJECT_ACTION, id);
        await drain();
        expect(await status(id)).toBe('rejected');
      }
      calls = [];
      pageChannelError = new SlackApiError('chat.postMessage', 'internal_error');
      await post((await setup({ entity: 'projects/routed' })).id);
      expect(channels()).toEqual([]);
    }, 60_000);

    test('members of the page channel decide, the edit lands there, and it still works after the page changes channel', async () => {
      const { id } = await setup({ entity: 'projects/routed' });
      await post(id);
      expect(await click('U_BOB', FACT_ACCEPT_ACTION, id, 'C0OTHER000')).toMatchObject({ queued: false });
      await click('U_ALICE', FACT_ACCEPT_ACTION, id, PAGE_CHANNEL);
      await drain();
      expect(await status(id)).toBe('pending');
      expect(calls.find(c => c.method === 'postEphemeral')?.args.slice(0, 2)).toEqual([PAGE_CHANNEL, 'U_ALICE']);
      await page('projects/routed', { status: 'active', slack_channels: ['C0SECOND99'] });
      expect(await click('U_BOB', FACT_ACCEPT_ACTION, id, PAGE_CHANNEL)).toMatchObject({ queued: true });
      await drain();
      await drain();
      expect(await status(id)).toBe('accepted');
      expect(calls.find(c => c.method === 'updateMessage')?.args[0]).toBe(PAGE_CHANNEL);
    }, 60_000);

    test('a take button is only taken from the sink channel', async () => {
      const { id } = await setup({ entity: 'projects/routed/design' });
      await post(id);
      const [posted] = channels();
      expect(await click('U_BOB', ACCEPT_ACTION, id, posted === CHANNEL ? PAGE_CHANNEL : posted)).toMatchObject({ queued: false });
    }, 60_000);
  });
});
