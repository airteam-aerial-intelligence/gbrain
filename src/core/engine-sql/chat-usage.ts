import { throwIfRequestAborted } from '../request-signal.ts';
import type { LegacyUnscopedRead } from './brands.ts';

/**
 * One `chat_usage_log` row. `created_at` defaults to the database clock; the sink never sets it (parity fixtures age a
 * row with it).
 */
export interface ChatUsageLogRow {
  model: string;
  provider: string | null;
  phase: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number | null;
  created_at?: Date | string | null;
}

export interface ChatUsageAggregateRow {
  model: string;
  phase: string | null;
  calls: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number | null;
  unpriced_calls: number;
}

export interface ChatUsageWindow {
  rows: ChatUsageAggregateRow[];
  logged_since: string | null;
  /** Airteam fork: calls and cost per provider-call kind (chat, expansion, embedding, ...). Absent when unknown. */
  by_kind?: Array<{ kind: string; calls: number; cost_usd: number | null }>;
}

const LOG_CHAT_USAGE_SQL = `INSERT INTO chat_usage_log
         (model, provider, phase, input_tokens, output_tokens,
          cache_read_tokens, cache_write_tokens, cost_usd, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, COALESCE($9::text::timestamptz, now()))`;

/** Appends one row to the chat usage ledger (the engine chat usage sink). */
export async function logChatUsage(exec: { executeRaw(sql: string, params?: unknown[]): Promise<unknown[]> }, r: ChatUsageLogRow): Promise<void> {
  await exec.executeRaw(LOG_CHAT_USAGE_SQL, [
    r.model, r.provider, r.phase, r.input_tokens, r.output_tokens, r.cache_read_tokens, r.cache_write_tokens, r.cost_usd,
    r.created_at ?? null,
  ]);
}

const READ_CHAT_USAGE_SQL = `SELECT chat_usage_log.model,
                chat_usage_log.phase,
                count(*)::int                                                 AS calls,
                sum(chat_usage_log.input_tokens)::float8                      AS input_tokens,
                sum(chat_usage_log.output_tokens)::float8                     AS output_tokens,
                sum(chat_usage_log.cache_read_tokens)::float8                 AS cache_read_tokens,
                sum(chat_usage_log.cache_write_tokens)::float8                AS cache_write_tokens,
                sum(chat_usage_log.cost_usd)::float8                          AS cost_usd,
                count(*) FILTER (WHERE chat_usage_log.cost_usd IS NULL)::int  AS unpriced_calls
         FROM chat_usage_log
         WHERE chat_usage_log.created_at >= now() - make_interval(days => $1)
         GROUP BY chat_usage_log.model, chat_usage_log.phase
         ORDER BY sum(chat_usage_log.cost_usd) DESC NULLS LAST,
                  chat_usage_log.model COLLATE "C",
                  chat_usage_log.phase COLLATE "C" NULLS FIRST`;

// Airteam fork: `kind` is a bootstrap-added attribution column (usage observability); NULL = a legacy chat row.
const READ_CHAT_USAGE_BY_KIND_SQL = `SELECT coalesce(chat_usage_log.kind, 'chat') AS kind,
                count(*)::int                         AS calls,
                sum(chat_usage_log.cost_usd)::float8  AS cost_usd
         FROM chat_usage_log
         WHERE chat_usage_log.created_at >= now() - make_interval(days => $1)
         GROUP BY 1
         ORDER BY 3 DESC NULLS LAST, 1 COLLATE "C"`;

const num = (value: unknown): number => Number(value ?? 0);

/**
 * The ledger sums per `(model, phase)` in the trailing `days`, and the first
 * ledger time. Cost remains the primary order; the model/phase tie-breaks make
 * formerly unspecified SQL ties deterministic and match the Rust store.
 */
export async function readChatUsage(exec: LegacyUnscopedRead, days: number): Promise<ChatUsageWindow> {
  throwIfRequestAborted();
  const rows = await exec.executeRaw<Record<string, unknown>>(READ_CHAT_USAGE_SQL, [days]);
  const [since] = await exec.executeRaw<{ since: string | null }>('SELECT min(created_at)::text AS since FROM chat_usage_log');
  let byKind: Array<Record<string, unknown>> = [];
  try {
    byKind = await exec.executeRaw<Record<string, unknown>>(READ_CHAT_USAGE_BY_KIND_SQL, [days]);
  } catch { /* silent-read-ok: the schema bootstrap has not added the kind column yet */ }
  return {
    by_kind: byKind.map(row => ({
      kind: String(row.kind),
      calls: num(row.calls),
      cost_usd: row.cost_usd === null || row.cost_usd === undefined ? null : Number(row.cost_usd),
    })),
    rows: rows.map((row) => ({
      model: String(row.model),
      phase: (row.phase as string | null) ?? null,
      calls: num(row.calls),
      input_tokens: num(row.input_tokens),
      output_tokens: num(row.output_tokens),
      cache_read_tokens: num(row.cache_read_tokens),
      cache_write_tokens: num(row.cache_write_tokens),
      cost_usd: row.cost_usd === null || row.cost_usd === undefined ? null : Number(row.cost_usd),
      unpriced_calls: num(row.unpriced_calls),
    })),
    logged_since: since?.since ?? null,
  };
}
