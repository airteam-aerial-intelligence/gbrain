/**
 * The notification outbox (table `notification_outbox`, created on first use by ensureNotificationOutbox): durable, retried, at-most-once-queued
 * deliveries. A row is unique per (sink, event, subject), so emitting the same event twice queues it once. A
 * dispatcher claims due rows with a lease (a crashed dispatcher's rows come back when the lease lapses), hands each
 * to its sink, and records the outcome: delivered (with what the sink returned), skipped (nothing to do), or a
 * retry with exponential backoff until MAX_ATTEMPTS, then failed.
 */
import type { BrainEngine } from '../engine.ts';

export const MAX_ATTEMPTS = 10;
const LEASE_SECONDS = 120;
const BACKOFF_BASE_SECONDS = 30;
const BACKOFF_CAP_SECONDS = 3600;
const ERROR_MAX_CHARS = 500;

export type OutboxStatus = 'pending' | 'delivered' | 'skipped' | 'failed';

/**
 * The table, created by idempotent DDL on first use rather than a numbered schema migration: the migration runner
 * applies versions above the recorded one, so a fork-only version would make a brain skip upstream migrations of the
 * same or lower number after a later upgrade. test/fork-only-schema-guard.test.ts fails if a migration or schema file
 * ever defines this table too, so that is reconciled on purpose.
 */
export const NOTIFICATION_OUTBOX_DDL = [
  `CREATE TABLE IF NOT EXISTS notification_outbox (
  id BIGSERIAL PRIMARY KEY,
  sink TEXT NOT NULL,
  event TEXT NOT NULL,
  subject TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'skipped', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  lease_until TIMESTAMPTZ,
  last_error TEXT,
  delivery JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_at TIMESTAMPTZ
)`,
  'CREATE UNIQUE INDEX IF NOT EXISTS notification_outbox_once_idx ON notification_outbox (sink, event, subject)',
  `CREATE INDEX IF NOT EXISTS notification_outbox_due_idx ON notification_outbox (next_attempt_at) WHERE status = 'pending'`,
  `DO $rls$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles pr WHERE pg_has_role(current_user, pr.oid, 'USAGE') AND (pr.rolbypassrls OR pr.rolsuper)) THEN
    ALTER TABLE notification_outbox ENABLE ROW LEVEL SECURITY;
  END IF;
END $rls$`,
];

/** Every column the outbox code reads or writes. A table missing one was created by some other schema, not NOTIFICATION_OUTBOX_DDL. */
export const NOTIFICATION_OUTBOX_COLUMNS = ['id', 'sink', 'event', 'subject', 'payload', 'status', 'attempts', 'next_attempt_at',
  'lease_until', 'last_error', 'delivery', 'created_at', 'delivered_at'] as const;

const outboxReady = new WeakSet<BrainEngine>();
/**
 * Create the table when it is absent; when it is present, check it has the shape this module writes. `CREATE TABLE IF
 * NOT EXISTS` would otherwise keep a same-named table of another shape (say, one a later schema migration defines) and
 * every delivery would fail later on a missing column; this fails once, up front, naming the columns.
 */
export async function ensureNotificationOutbox(engine: BrainEngine): Promise<void> {
  if (await openNotificationOutbox(engine)) return;
  for (const statement of NOTIFICATION_OUTBOX_DDL) await engine.executeRaw(statement);
  outboxReady.add(engine);
}

/** Whether the table is there, in this module's shape. Reads use it, so a brain that never queued a notification keeps no table. */
async function openNotificationOutbox(engine: BrainEngine): Promise<boolean> {
  if (outboxReady.has(engine)) return true;
  const columns = await engine.executeRaw<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'notification_outbox'`);
  if (columns.length === 0) return false;
  const have = new Set(columns.map(c => c.column_name));
  const missing = NOTIFICATION_OUTBOX_COLUMNS.filter(c => !have.has(c));
  if (missing.length > 0) {
    throw new Error(`notification_outbox exists but lacks column(s) ${missing.join(', ')}: it was created by another schema, not this module's DDL. `
      + 'Reconcile src/core/notifications/outbox.ts with that schema before delivering notifications.');
  }
  outboxReady.add(engine);
  return true;
}

export interface OutboxRow {
  id: number;
  sink: string;
  event: string;
  subject: string;
  payload: Record<string, unknown>;
  status: OutboxStatus;
  attempts: number;
  last_error: string | null;
  delivery: Record<string, unknown> | null;
  created_at: string | Date;
}

const jsonObject = (value: unknown): Record<string, unknown> | null => {
  if (value == null) return null;
  if (typeof value === 'string') { try { return JSON.parse(value) as Record<string, unknown>; } catch { return null; } }
  return typeof value === 'object' ? value as Record<string, unknown> : null;
};

function normalize(row: OutboxRow): OutboxRow {
  return { ...row, id: Number(row.id), attempts: Number(row.attempts), payload: jsonObject(row.payload) ?? {}, delivery: jsonObject(row.delivery) };
}

/** Queue one delivery; false when the same (sink, event, subject) is already queued or done. */
export async function enqueue(engine: BrainEngine, row: { sink: string; event: string; subject: string; payload: Record<string, unknown> }): Promise<boolean> {
  await ensureNotificationOutbox(engine);
  const inserted = await engine.executeRaw<{ id: number }>(
    `INSERT INTO notification_outbox (sink, event, subject, payload)
     VALUES ($1, $2, $3, $4::text::jsonb)
     ON CONFLICT (sink, event, subject) DO NOTHING
     RETURNING id`,
    [row.sink, row.event, row.subject, JSON.stringify(row.payload)],
  );
  return inserted.length > 0;
}

/**
 * Claim up to `limit` due rows (oldest first) under a lease. Rows of a sink not in `sinks` are left alone, so a host
 * that cannot deliver a sink (no credential there) never burns its attempts.
 */
export async function claimDue(engine: BrainEngine, sinks: string[], limit = 20): Promise<OutboxRow[]> {
  if (sinks.length === 0 || !await openNotificationOutbox(engine)) return [];
  const rows = await engine.executeRaw<OutboxRow>(
    `UPDATE notification_outbox SET lease_until = now() + make_interval(secs => $3), attempts = attempts + 1
      WHERE id IN (
        SELECT id FROM notification_outbox
         WHERE status = 'pending' AND next_attempt_at <= now() AND (lease_until IS NULL OR lease_until < now())
           AND sink = ANY($1::text[])
         ORDER BY id
         LIMIT $2
         FOR UPDATE SKIP LOCKED)
      RETURNING id, sink, event, subject, payload, status, attempts, last_error, delivery, created_at`,
    [sinks, limit, LEASE_SECONDS],
  );
  return rows.map(normalize).sort((a, b) => a.id - b.id);
}

export async function markDelivered(engine: BrainEngine, id: number, delivery: Record<string, unknown> | null): Promise<void> {
  await engine.executeRaw(
    `UPDATE notification_outbox SET status = 'delivered', delivered_at = now(), lease_until = NULL, last_error = NULL,
            delivery = COALESCE($2::text::jsonb, delivery)
      WHERE id = $1`,
    [id, delivery ? JSON.stringify(delivery) : null],
  );
}

export async function markSkipped(engine: BrainEngine, id: number, reason: string): Promise<void> {
  await engine.executeRaw(
    `UPDATE notification_outbox SET status = 'skipped', lease_until = NULL, last_error = $2 WHERE id = $1`,
    [id, reason.slice(0, ERROR_MAX_CHARS)],
  );
}

/** Record a failed attempt: retry after backoff, or give up (status failed) at MAX_ATTEMPTS or when not retryable. */
export async function markFailed(engine: BrainEngine, row: Pick<OutboxRow, 'id' | 'attempts'>, error: string, retryable = true): Promise<OutboxStatus> {
  const give_up = !retryable || row.attempts >= MAX_ATTEMPTS;
  const delay = Math.min(BACKOFF_CAP_SECONDS, BACKOFF_BASE_SECONDS * 2 ** Math.max(0, row.attempts - 1));
  await engine.executeRaw(
    `UPDATE notification_outbox
        SET status = $2, lease_until = NULL, last_error = $3, next_attempt_at = now() + make_interval(secs => $4)
      WHERE id = $1`,
    [row.id, give_up ? 'failed' : 'pending', error.slice(0, ERROR_MAX_CHARS), delay],
  );
  return give_up ? 'failed' : 'pending';
}

/** What a sink recorded for an earlier event on the same subject (e.g. the Slack message a decision edits). */
export async function deliveryOf(engine: BrainEngine, sink: string, event: string, subject: string): Promise<{ status: OutboxStatus; delivery: Record<string, unknown> | null } | null> {
  if (!await openNotificationOutbox(engine)) return null;
  const rows = await engine.executeRaw<{ status: OutboxStatus; delivery: unknown }>(
    'SELECT status, delivery FROM notification_outbox WHERE sink = $1 AND event = $2 AND subject = $3', [sink, event, subject]);
  return rows[0] ? { status: rows[0].status, delivery: jsonObject(rows[0].delivery) } : null;
}

/** Store a sink's delivery record on a row it did not just claim (e.g. after a later update). */
export async function setDelivery(engine: BrainEngine, sink: string, event: string, subject: string, delivery: Record<string, unknown>): Promise<void> {
  await ensureNotificationOutbox(engine);
  await engine.executeRaw('UPDATE notification_outbox SET delivery = $4::text::jsonb WHERE sink = $1 AND event = $2 AND subject = $3',
    [sink, event, subject, JSON.stringify(delivery)]);
}

export interface OutboxCounts { sink: string; event: string; status: OutboxStatus; n: number }

export async function outboxCounts(engine: BrainEngine): Promise<OutboxCounts[]> {
  if (!await openNotificationOutbox(engine)) return [];
  const rows = await engine.executeRaw<OutboxCounts>(
    'SELECT sink, event, status, count(*)::int AS n FROM notification_outbox GROUP BY sink, event, status ORDER BY sink, event, status');
  return rows.map(r => ({ ...r, n: Number(r.n) }));
}

/** Most recent failures, for `notify status`. */
export async function recentFailures(engine: BrainEngine, limit = 10): Promise<Array<Pick<OutboxRow, 'id' | 'sink' | 'event' | 'subject' | 'attempts' | 'last_error' | 'status'>>> {
  if (!await openNotificationOutbox(engine)) return [];
  const rows = await engine.executeRaw<OutboxRow>(
    `SELECT id, sink, event, subject, attempts, last_error, status FROM notification_outbox
      WHERE last_error IS NOT NULL AND status IN ('pending', 'failed') ORDER BY id DESC LIMIT $1`, [limit]);
  return rows.map(r => ({ ...r, id: Number(r.id), attempts: Number(r.attempts) }));
}

/** Put failed rows back in the queue (`notify retry`). */
export async function requeueFailed(engine: BrainEngine, sink?: string): Promise<number> {
  if (!await openNotificationOutbox(engine)) return 0;
  const rows = await engine.executeRaw<{ id: number }>(
    `UPDATE notification_outbox SET status = 'pending', attempts = 0, next_attempt_at = now(), lease_until = NULL
      WHERE status = 'failed' AND ($1::text IS NULL OR sink = $1) RETURNING id`, [sink ?? null]);
  return rows.length;
}
