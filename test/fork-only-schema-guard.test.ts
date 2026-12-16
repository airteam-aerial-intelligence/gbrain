/**
 * Fork-only schema: `notification_outbox` (notifications/outbox.ts) and the take-proposal review columns `acted_via`,
 * `decision_reason` (take-proposal-schema.ts) are created by idempotent DDL on first use, not by numbered schema
 * migrations. That is safe only while no other schema defines the same names.
 *
 * Protects: (1) an upstream merge that brings a migration or schema.sql DDL for any of those names fails this test,
 * so the merge stops and the fork DDL is reconciled on purpose (adopt the upstream migration and drop the ensure, or
 * convert), instead of IF NOT EXISTS quietly keeping whichever shape got there first — a fresh brain would then get
 * upstream's table and an existing brain the fork's; (2) an outbox table of another shape is refused up front, naming
 * the missing columns, instead of every delivery failing later.
 * Seams: the source tree read as text; a repo-less PGLite brain for the shape check.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { ensureNotificationOutbox } from '../src/core/notifications/outbox.ts';

const ROOT = resolve(import.meta.dir, '..');
const FORK_DDL_OWNERS = new Set(['src/core/notifications/outbox.ts', 'src/core/take-proposal-schema.ts']);

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) sourceFiles(path, out);
    else if (/\.(ts|sql)$/.test(entry)) out.push(path);
  }
  return out;
}

/** DDL that defines a fork-only name, anywhere in src/ outside the two modules that own it. */
function foreignDefinitions(): string[] {
  const hits: string[] = [];
  for (const file of sourceFiles(join(ROOT, 'src'))) {
    const rel = relative(ROOT, file);
    if (FORK_DDL_OWNERS.has(rel)) continue;
    const text = readFileSync(file, 'utf8');
    if (/CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:\w+\.)?"?notification_outbox\b/i.test(text)) hits.push(`${rel}: CREATE TABLE notification_outbox`);
    for (const m of text.matchAll(/ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:\w+\.)?"?take_proposals\b[^;`]*/gi)) {
      if (/\b(acted_via|decision_reason)\b/i.test(m[0])) hits.push(`${rel}: ALTER TABLE take_proposals ... ${m[0].match(/\b(acted_via|decision_reason)\b/i)![0]}`);
    }
    for (const m of text.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:\w+\.)?"?take_proposals"?\s*\(([\s\S]*?)\n\s*\)/gi)) {
      if (/\b(acted_via|decision_reason)\b/i.test(m[1]!)) hits.push(`${rel}: CREATE TABLE take_proposals defines a review column`);
    }
  }
  return hits;
}

describe('fork-only schema guard', () => {
  test('no migration or schema file defines notification_outbox or the take-proposal review columns', () => {
    const hits = foreignDefinitions();
    if (hits.length > 0) {
      throw new Error('Another schema now defines a name the fork creates on first use:\n  ' + hits.join('\n  ')
        + '\nReconcile on purpose: compare shapes, then adopt that definition (remove the ensure DDL in the owning module, '
        + 'and convert existing brains if the shapes differ). Do not just delete this test.');
    }
    expect(hits).toEqual([]);
  });

  test('the guard sees the DDL patterns it is meant to catch', () => {
    const probe = (text: string) => /CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:\w+\.)?"?notification_outbox\b/i.test(text);
    expect(probe('CREATE TABLE IF NOT EXISTS notification_outbox (id BIGSERIAL)')).toBe(true);
    expect(probe('create table public.notification_outbox (')).toBe(true);
    expect(probe('SELECT * FROM notification_outbox')).toBe(false);
  });
});

describe('ensureNotificationOutbox shape check', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite', embedding_disabled: true } as never);
    await engine.initSchema();
  }, 120_000);
  afterAll(async () => { await disposePersistenceConsumer(engine); await engine.disconnect(); });

  test('creates the table when absent, then accepts its own shape', async () => {
    await ensureNotificationOutbox(engine);
    const rows = await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'notification_outbox'");
    expect(Number(rows[0]!.n)).toBeGreaterThan(10);
  });

  test('a same-named table of another shape is refused, naming the missing columns', async () => {
    const other = new PGLiteEngine();
    await other.connect({ engine: 'pglite', embedding_disabled: true } as never);
    try {
      await other.initSchema();
      await other.executeRaw('CREATE TABLE notification_outbox (id BIGSERIAL PRIMARY KEY, channel TEXT, body JSONB)');
      await expect(ensureNotificationOutbox(other)).rejects.toThrow(/lacks column\(s\) sink, event, subject/);
    } finally { await disposePersistenceConsumer(other); await other.disconnect(); }
  }, 120_000);
});
