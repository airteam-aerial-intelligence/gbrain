/**
 * Airteam fork operations, dispatched through their registered handlers as a trusted local caller.
 *
 * 1. Protects: initiative_start creates an active initiative page; initiative_bind_slack refuses without a Slack bot
 *    token and queues a first sync that extracts facts; finish_initiative and initiative_merge_apply refuse or preview without writing; idea_submit creates an
 *    open idea page; notify_status, notify_backfill, notify_drain and notify_retry answer on an empty outbox.
 * 2. Fails when: an op loses its handler, writes on a dry run or refusal, or a precondition stops being checked.
 * 3. Existing coverage: test/initiatives-ideas.test.ts and test/initiatives-merge.test.ts drive the store, ideas and
 *    merge functions; test/notification-sinks.test.ts drives drainOnce. This file dispatches the operations themselves.
 * 4. Real seams: the operation registry and a PGLite brain; a fake Slack API; no model or network.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { loadOperation } from '../src/core/operation-load.ts';
import { localContext, readPage } from '../src/core/initiatives/store.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { withEnv } from './helpers/with-env.ts';
import { slackFetch, slackTestToken } from './helpers/slack-fixture.ts';

let engine: PGLiteEngine;
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 120_000);
afterAll(async () => { await disposePersistenceConsumer(engine); await engine.disconnect(); });

async function run(name: string, params: Record<string, unknown>, ctx: OperationContext = localContext(engine, 'default')): Promise<any> {
  const op = await loadOperation(name);
  if (!op) throw new Error(`operation ${name} is not registered`);
  return op.handler(ctx, params);
}

describe('initiative and idea operations', () => {
  const NO_SLACK = { GBRAIN_CONNECTOR_SLACK_TOKEN: undefined, SLACK_BOT_TOKEN: undefined };

  test('initiative_start creates an active initiative page under the initiatives prefix', async () => {
    const out = await run('initiative_start', { title: 'Coverage Alpha', body: '## Problem\nThe coverage gap.\n' });
    expect(out.slug).toBe('initiatives/coverage-alpha');
    const page = await readPage(engine, 'default', 'initiatives/coverage-alpha');
    expect(page?.type).toBe('initiative');
    expect(page?.frontmatter.status).toBe('active');
  });

  test('initiative_start refuses a missing body', async () => {
    await expect(run('initiative_start', { title: 'No Body' })).rejects.toMatchObject({ code: 'invalid_params' });
  });

  test('initiative_bind_slack refuses without a Slack bot token and leaves the page unbound', async () => withEnv(NO_SLACK, async () => {
    await expect(run('initiative_bind_slack', { slug: 'initiatives/coverage-alpha', channel: 'general' })).rejects.toMatchObject({ code: 'slack_not_configured' });
    const page = await readPage(engine, 'default', 'initiatives/coverage-alpha');
    expect(page?.frontmatter.slack_channels ?? []).toEqual([]);
  }));

  // The first sync imports the channel's whole history window, and an unchanged day is never offered to the extractor
  // again: a sync job without `noExtract: false` leaves those days without facts for the initiative.
  test('initiative_bind_slack queues a first sync that extracts facts', async () => {
    await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('init-slack', 'init-slack', '{"kind":"slack","s_channels_from":"initiatives"}'::jsonb)`);
    const realFetch = globalThis.fetch;
    globalThis.fetch = slackFetch({ teamId: 'T0COVERAGE', calls: [], users: {}, channels: [{ id: 'C0COVERAGE1', name: 'coverage', member: true, messages: [] }] }) as never;
    try {
      const out = await withEnv({ ...NO_SLACK, GBRAIN_CONNECTOR_SLACK_TOKEN: slackTestToken() },
        () => run('initiative_bind_slack', { slug: 'initiatives/coverage-alpha', channel: 'C0COVERAGE1' }));
      expect(out.status).toBe('bound');
      expect(out.sync_jobs).toHaveLength(1);
      const [job] = await engine.executeRaw<{ name: string; source: string; no_extract: string | null }>(
        `SELECT name, data->>'sourceId' AS source, data->>'noExtract' AS no_extract FROM minion_jobs WHERE id = $1`, [out.sync_jobs[0]]);
      expect(job).toEqual({ name: 'sync', source: 'init-slack', no_extract: 'false' });
    } finally { globalThis.fetch = realFetch; }
  });

  test('finish_initiative dry run lists the steps and changes nothing', async () => {
    const out = await run('finish_initiative', { slug: 'initiatives/coverage-alpha', outcome: 'cancelled', dry_run: true });
    expect(out.status).toBe('dry_run');
    expect((await readPage(engine, 'default', 'initiatives/coverage-alpha'))?.frontmatter.status).toBe('active');
    await expect(run('finish_initiative', { slug: 'initiatives/coverage-alpha', outcome: 'shipped' })).rejects.toMatchObject({ code: 'invalid_params' });
  });

  test('initiative_merge_apply refuses an initiative that is not done', async () => {
    await expect(run('initiative_merge_apply', { slug: 'initiatives/coverage-alpha' })).rejects.toMatchObject({ code: 'initiative_not_done' });
  });

  test('idea_submit creates an open idea page', async () => {
    const out = await run('idea_submit', { text: 'Coverage idea: a quieter dashboard.', title: 'Quieter dashboard', allow_duplicate: true });
    expect(out.status).toBe('created');
    const page = await readPage(engine, 'default', out.slug);
    expect(page?.type).toBe('idea');
    expect(page?.frontmatter.status).toBe('open');
    await expect(run('idea_submit', {})).rejects.toMatchObject({ code: 'invalid_params' });
  });
});

describe('notification outbox operations', () => {
  test('notify_status reports the sinks and an empty queue', async () => {
    const out = await run('notify_status', {});
    expect(Array.isArray(out.sinks)).toBe(true);
    expect(Array.isArray(out.queue)).toBe(true);
    expect(out.recent_failures).toEqual([]);
  });

  test('notify_backfill refuses a weight outside 0..1', async () => {
    await expect(run('notify_backfill', { min_weight: 2 })).rejects.toMatchObject({ code: 'invalid_params' });
  });

  test('notify_drain and notify_retry on a dry run change nothing', async () => {
    const dry = { ...localContext(engine, 'default'), dryRun: true } as OperationContext;
    expect(await run('notify_drain', {}, dry)).toEqual({ dry_run: true, action: 'notify_drain' });
    expect(await run('notify_retry', {}, dry)).toEqual({ dry_run: true, action: 'notify_retry' });
  });

  test('notify_retry requeues nothing on an empty outbox', async () => {
    expect(await run('notify_retry', {})).toEqual({ requeued: 0 });
  });
});
