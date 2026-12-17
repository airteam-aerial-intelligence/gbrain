/**
 * `jobs.executor`: which executor adapter runs this brain's background work.
 *
 * Resolution: env `GBRAIN_JOBS_EXECUTOR`, then the DB-plane config key
 * `jobs.executor`, then `minions` (the default, upstream behaviour). A value
 * that names no registered adapter is a configuration error, never a silent
 * fallback: falling back to minions when the operator chose another executor
 * would run the same work twice.
 */
import type { BrainEngine } from '../engine.ts';
import type { ExecutorKind } from './types.ts';

export const JOBS_EXECUTOR_KEY = 'jobs.executor';
export const JOBS_EXECUTOR_ENV = 'GBRAIN_JOBS_EXECUTOR';
export const DEFAULT_EXECUTOR_KIND: ExecutorKind = 'minions';

export class ExecutorConfigError extends Error {
  readonly code = 'executor_config_invalid';
  constructor(readonly value: string, readonly known: readonly string[]) {
    super(`jobs.executor is "${value}", which names no executor this build knows (${known.join(', ')}).`);
    this.name = 'ExecutorConfigError';
  }
}

/** Normalizes a raw setting: trimmed, lowercased; empty means unset. */
export function normalizeExecutorValue(raw: string | null | undefined): string | null {
  const v = (raw ?? '').trim().toLowerCase();
  return v.length ? v : null;
}

/** The configured kind, unvalidated (env > DB config > default). Never throws on a config read error: the default stands. */
export async function readConfiguredExecutorKind(engine: Pick<BrainEngine, 'getConfig'> | null): Promise<ExecutorKind> {
  const env = normalizeExecutorValue(process.env[JOBS_EXECUTOR_ENV]);
  if (env) return env;
  if (!engine) return DEFAULT_EXECUTOR_KIND;
  let raw: string | null = null;
  try { raw = await engine.getConfig(JOBS_EXECUTOR_KEY); } catch { raw = null; }
  return normalizeExecutorValue(raw) ?? DEFAULT_EXECUTOR_KIND;
}
