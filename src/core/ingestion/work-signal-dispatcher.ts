/**
 * The production ingestion dispatcher: every validated, deduplicated event
 * becomes an `ingest_received` work signal through the configured executor
 * (src/core/executor). Under minions that is the `ingest_capture` job the
 * daemon always queued; the capture body is a durable work item under every
 * executor.
 */
import type { BrainEngine } from '../engine.ts';
import type { DispatchOutcome, IngestionDispatcher } from './daemon.ts';

export function makeIngestCaptureDispatcher(engine: BrainEngine): IngestionDispatcher {
  return async (event): Promise<DispatchOutcome> => {
    try {
      const { workSignalFor } = await import('../executor/registry.ts');
      const idempotencyKey = `ingest:daemon:${event.source_kind}:${event.source_id}:${event.content_hash}`;
      const receipt = await (await workSignalFor(engine)).emit({
        type: 'ingest_received',
        sourceId: null,
        payload: { source_kind: event.source_kind, content_hash: event.content_hash, content_type: event.content_type },
        idempotencyKey,
        durable: true,
        job: { name: 'ingest_capture', data: { event }, opts: { idempotency_key: idempotencyKey } },
      });
      return receipt.kind === 'job' ? { kind: 'queued', jobId: receipt.job.id } : { kind: 'queued' };
    } catch (e) {
      return { kind: 'failed', error: e instanceof Error ? e.message : String(e) };
    }
  };
}
