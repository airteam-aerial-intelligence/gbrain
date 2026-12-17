/**
 * Runs a Minions handler body without a queue: builds the job context a
 * handler expects (data, signal, deadline, idempotency key) with no lock, no
 * inbox and no row behind it, and calls the handler in this process. Lets an
 * executor that is not Minions reuse a built-in handler as a plain function.
 *
 * Progress and log lines go to the optional sinks; token updates are dropped
 * (spend is metered by the gateway's budget tracker, not the job row).
 */
import type { InboxMessage, MinionHandler, MinionJobContext, TokenUpdate, TranscriptEntry } from '../minions/types.ts';

export interface InlineJobInput {
  name: string;
  data: Record<string, unknown>;
  signal?: AbortSignal;
  deadlineAtMs?: number | null;
  idempotencyKey?: string | null;
  onProgress?: (progress: unknown) => void;
  onLog?: (message: string | TranscriptEntry) => void;
}

/** A job context for an in-process run. `id` is 0: there is no job row. */
export function inlineJobContext(input: InlineJobInput): MinionJobContext {
  const signal = input.signal ?? new AbortController().signal;
  return {
    id: 0,
    name: input.name,
    data: input.data,
    submission_authority: null,
    attempts_made: 0,
    idempotency_key: input.idempotencyKey ?? null,
    signal,
    deadlineAtMs: input.deadlineAtMs ?? null,
    shutdownSignal: new AbortController().signal,
    updateProgress: async (progress: unknown) => { input.onProgress?.(progress); },
    updateTokens: async (_tokens: TokenUpdate) => {},
    log: async (message: string | TranscriptEntry) => { input.onLog?.(message); },
    isActive: async () => !signal.aborted,
    readInbox: async (): Promise<InboxMessage[]> => [],
  };
}

/** Calls `handler` with an inline job context and returns its result. */
export async function runHandlerInline(handler: MinionHandler, input: InlineJobInput): Promise<unknown> {
  return handler(inlineJobContext(input));
}
