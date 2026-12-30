/**
 * Queue take_proposal.created (or, with `facts`, fact_proposal.created) for proposals that are already pending (they were proposed before a sink existed).
 * Nothing posts them on its own: an operator runs `gbrain notify-backfill` with a limit, so turning a sink on never
 * floods a channel with the whole backlog. Each sink's filter still applies; a proposal already queued for a sink is
 * not queued again.
 */
import type { BrainEngine } from '../engine.ts';
import { factFilterMatches, filterMatches, loadSinks, sinkWantsEvent, type SinkConfig } from './config.ts';
import { enqueue } from './outbox.ts';
import { listProposals } from '../ai/decide/proposals-store.ts';
import { emitFactProposalEvent, readFactProposal } from './emit-facts.ts';
import { kickDispatcher, proposalPayload, proposalSubject, readProposalRows } from './emit.ts';

export interface BackfillOpts { sink?: string; minWeight?: number; limit?: number; ids?: number[]; dryRun?: boolean; facts?: boolean }
export interface BackfillResult { sinks: string[]; matched: number[]; queued: Array<{ sink: string; id: number }> }

export async function backfillCreated(engine: BrainEngine, opts: BackfillOpts = {}): Promise<BackfillResult> {
  const { sinks: all, error } = await loadSinks(engine, { fresh: true });
  if (error) throw new Error(`notify.sinks is invalid: ${error}`);
  const event = opts.facts ? 'fact_proposal.created' : 'take_proposal.created';
  const sinks = all.filter(s => sinkWantsEvent(s, event) && (!opts.sink || s.name === opts.sink));
  if (opts.sink && sinks.length === 0) throw new Error(`no enabled sink '${opts.sink}' receives ${event}`);
  const limit = Math.max(1, Math.min(1000, Math.floor(opts.limit ?? 20)));
  if (opts.facts) return backfillFacts(engine, sinks, limit, opts);
  const ids = opts.ids?.length ? opts.ids : (await engine.executeRaw<{ id: number }>(
    `SELECT id FROM take_proposals WHERE status = 'pending' AND ($1::real IS NULL OR weight >= $1::real)
      ORDER BY weight DESC, proposed_at DESC, id DESC`, [opts.minWeight ?? null])).map(r => Number(r.id));
  const result: BackfillResult = { sinks: sinks.map(s => s.name), matched: [], queued: [] };
  const byId = new Map((await readProposalRows(engine, ids)).map(row => [Number(row.id), row]));
  for (const id of ids) {
    const row = byId.get(id);
    if (!row) continue;
    if (result.matched.length >= limit) break;
    if (row.status !== 'pending' && !opts.ids?.length) continue;
    const subject = { weight: Number(row.weight), kind: row.kind, page_slug: row.page_slug, holder: row.holder, source_id: row.source_id };
    const targets = sinks.filter(sink => filterMatches(sink.filter, subject));
    if (targets.length === 0) continue;
    result.matched.push(Number(row.id));
    if (opts.dryRun) continue;
    for (const sink of targets) {
      if (await enqueue(engine, { sink: sink.name, event: 'take_proposal.created', subject: proposalSubject(Number(row.id)),
        payload: proposalPayload('take_proposal.created', row) as unknown as Record<string, unknown> })) result.queued.push({ sink: sink.name, id: Number(row.id) });
    }
  }
  if (result.queued.length) kickDispatcher();
  return result;
}

/** Pending fact replacement proposals, oldest first; a pair that is not world-visible is left out. */
async function backfillFacts(engine: BrainEngine, sinks: SinkConfig[], limit: number, opts: BackfillOpts): Promise<BackfillResult> {
  const result: BackfillResult = { sinks: sinks.map(s => s.name), matched: [], queued: [] };
  const ids = opts.ids?.length ? opts.ids : (await listProposals(engine, { status: 'pending', limit: 1000 })).map(p => p.id);
  for (const id of ids) {
    if (result.matched.length >= limit) break;
    const read = await readFactProposal(engine, id);
    const targets = read?.shareable ? sinks.filter(sink => factFilterMatches(sink.filter, read.proposal)) : [];
    if (targets.length === 0) continue;
    result.matched.push(id);
    if (opts.dryRun) continue;
    for (const sink of targets) if (await emitFactProposalEvent(engine, 'fact_proposal.created', [id], { sinks: [sink] })) result.queued.push({ sink: sink.name, id });
  }
  return result;
}
