/**
 * `gbrain auth create <name> --like <token>`: a rotated token is born with the old token's grant, so rotation cannot
 * silently fall back to the defaults (takes holders ['world'] only). Real CLI subprocess against a sandboxed PGLite
 * brain, the same harness as auth-rescope-unified.test.ts. Serial: each CLI call takes the PGLite lock.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createEngine } from '../src/core/engine-factory.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { parseAuthCreateArgs } from '../src/commands/auth.ts';
import { mergeLikeTemplate, type LikeTemplate } from '../src/commands/auth-like.ts';

const CLI = join(resolve(import.meta.dir, '..'), 'src', 'cli.ts');
let root: string, home: string, db: string;

function env(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) out[key] = value;
  for (const key of ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_BRAIN_ID', 'GBRAIN_SOURCE', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY']) delete out[key];
  return { ...out, HOME: home, GBRAIN_HOME: home, GBRAIN_SELF_UPGRADE_MODE: 'off', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SWEEP: '0' };
}

async function cli(...args: string[]) {
  const proc = Bun.spawn(['bun', 'run', CLI, ...args], { cwd: root, env: env(), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, exitCode };
}

async function withBrain<T>(run: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const config = { engine: 'pglite' as const, database_path: db };
  const engine = await createEngine(config);
  await engine.connect(config);
  try { return await run(engine); } finally { await disposePersistenceConsumer(engine); await engine.disconnect(); }
}

const tokenRows = (name: string) => withBrain(async engine =>
  engine.executeRaw<Record<string, unknown>>('SELECT * FROM access_tokens WHERE name = $1 AND revoked_at IS NULL ORDER BY created_at', [name]));
const pick = (r: Record<string, unknown>) => ({ scopes: r.scopes, source_grant: r.source_grant, source_id: r.source_id, federated_read: r.federated_read,
  allowed_operations: r.allowed_operations, takes_holders: r.takes_holders, min_trust: r.min_trust });

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'gb-auth-like-'));
  home = join(root, 'home');
  db = join(root, 'db');
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: db }));
  await withBrain(async engine => {
    await engine.initSchema();
    await engine.executeRaw("INSERT INTO sources(id,name) VALUES('other','other') ON CONFLICT DO NOTHING");
  });
}, 120_000);

afterAll(() => { rmSync(root, { recursive: true, force: true }); });

describe('parseAuthCreateArgs --like', () => {
  test('takes a value and keeps the positional name', () => {
    expect(parseAuthCreateArgs(['--like', 'old-token', 'new-token'])).toMatchObject({ name: 'new-token', like: 'old-token' });
    expect(parseAuthCreateArgs(['new-token', '--like', 'old-token'])).toMatchObject({ name: 'new-token', like: 'old-token' });
  });
  test('a missing value fails closed', () => {
    expect(parseAuthCreateArgs(['new-token', '--like']).error).toContain('like flag');
    expect(parseAuthCreateArgs(['new-token', '--like', '--scopes', 'read']).error).toContain('like flag');
  });
});

describe('mergeLikeTemplate', () => {
  const template: LikeTemplate = { id: 'x', name: 'old', scopes: ['read', 'write'], takesHolders: ['world', 'brain'],
    sources: { kind: 'federated', writeSource: 'other', readSources: ['other', 'default'] }, allowedOperations: ['get_page'], readShared: true, minTrust: 'agent_written', notCarried: [] };
  test('template axes carry when no flag is given', () => {
    expect(mergeLikeTemplate(template, {})).toEqual({ takesHolders: ['world', 'brain'], scopes: ['read', 'write'], sources: template.sources,
      allowedOperations: ['get_page'], readShared: true, minTrust: 'agent_written' });
  });
  test('explicit flags win; explicit sources drop the template read-shared switch', () => {
    const merged = mergeLikeTemplate(template, { takesHolders: ['world'], scopes: ['read'], sources: { kind: 'federated', writeSource: 'default', readSources: ['default'] } });
    expect(merged).toMatchObject({ takesHolders: ['world'], scopes: ['read'], readShared: false });
  });
  test('a grandfathered template stays grandfathered', () => {
    const { scopes: _drop, ...grandfathered } = template;
    expect('scopes' in mergeLikeTemplate(grandfathered, {})).toBe(false);
  });
});

describe('auth create --like', () => {
  test('a rotated token is born with the old grant: takes holders, scopes, sources, operations, min-trust', async () => {
    expect((await cli('auth', 'create', 'gw-r1', '--scopes', 'read,write', '--takes-holders', 'world,brain')).exitCode).toBe(0);
    expect((await cli('auth', 'rescope', '--token', 'gw-r1', '--sources', 'other,default', '--operations', 'get_page,search')).exitCode).toBe(0);
    expect((await cli('auth', 'set-min-trust', 'gw-r1', 'agent_written')).exitCode).toBe(0);

    const minted = await cli('auth', 'create', 'gw-r2', '--like', 'gw-r1');
    expect(minted.exitCode).toBe(0);
    expect(minted.stdout).toContain('Grant copied from token "gw-r1"');
    const [old] = await tokenRows('gw-r1');
    const [rotated] = await tokenRows('gw-r2');
    expect(pick(rotated!)).toEqual(pick(old!));
    expect(rotated!.takes_holders).toEqual(['world', 'brain']);
    expect(rotated!.grant_revision).toBe(1);

    // Without --like the same create falls back to the defaults: the trap --like closes.
    expect((await cli('auth', 'create', 'gw-plain', '--scopes', 'read,write')).exitCode).toBe(0);
    expect((await tokenRows('gw-plain'))[0]!.takes_holders).toEqual(['world']);
  }, 180_000);

  test('an explicit flag overrides the copied axis', async () => {
    expect((await cli('auth', 'create', 'gw-r3', '--like', 'gw-r1', '--takes-holders', 'world')).exitCode).toBe(0);
    const [row] = await tokenRows('gw-r3');
    expect(row!.takes_holders).toEqual(['world']);
    expect(row!.source_id).toBe('other');
  }, 120_000);

  test('an unknown or ambiguous template refuses and mints nothing', async () => {
    const missing = await cli('auth', 'create', 'gw-none', '--like', 'no-such-token');
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr).toContain('no active token named "no-such-token"');
    expect(await tokenRows('gw-none')).toHaveLength(0);

    expect((await cli('auth', 'create', 'dup')).exitCode).toBe(0);
    await withBrain(engine => engine.executeRaw("INSERT INTO access_tokens (name, token_hash) VALUES ('dup', 'hash-dup-2')"));
    const ambiguous = await cli('auth', 'create', 'gw-amb', '--like', 'dup');
    expect(ambiguous.exitCode).toBe(1);
    expect(ambiguous.stderr).toContain('pass the id');
    expect(await tokenRows('gw-amb')).toHaveLength(0);
  }, 120_000);
});
