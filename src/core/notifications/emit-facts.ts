/**
 * Event producers for fact replacement proposals (decide_proposals: "this newer fact makes that older one outdated"),
 * the counterpart of emit.ts. Proposals written by the conflict sweep or the claim-conflict lane queue
 * fact_proposal.created; a decision queues the event of the status it reached. Never throws: a failure to queue is
 * logged and the sweep or decision carries on.
 *
 * Both facts' text leaves the brain, so a pair is only sent while both facts are `world`-visible.
 */
import type { BrainEngine } from '../engine.ts';
import { getProposal } from '../ai/decide/proposals-store.ts';
import { loadPairFact, type PairFact } from '../facts/proposal-supersede.ts';
import { factFilterMatches, loadSinks, sinkWantsEvent, type FactProposalEvent, type SinkConfig } from './config.ts';
import { enqueue } from './outbox.ts';
import { kickDispatcher } from './emit.ts';
import type { FactProposalEventPayload } from './types.ts';

export const factProposalSubject = (id: number) => `fact_proposal:${id}`;

/** Who decided, and through which surface (`slack:<sink>`, `cli`). */
export interface ProposalActor { by: string | null; via: string }

const EVENT_OF_STATUS: Readonly<Record<string, FactProposalEvent>> = {
  accepted: 'fact_proposal.accepted', rejected: 'fact_proposal.rejected', stale: 'fact_proposal.stale', undone: 'fact_proposal.undone',
};

const day = (value: string | null | undefined): string | null => {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toISOString().slice(0, 10) : null;
};
const side = (id: number, fact: PairFact | null) => ({ id, text: fact?.fact ?? null, date: day(fact?.valid_from) });

/** The proposal as it is now; `shareable` is false when a fact is missing or not world-visible. */
export async function readFactProposal(engine: BrainEngine, id: number): Promise<{ proposal: FactProposalEventPayload['fact_proposal']; shareable: boolean } | null> {
  const row = await getProposal(engine, id);
  if (!row) return null;
  const [newer, older] = await Promise.all([loadPairFact(engine, row.new_fact_id), loadPairFact(engine, row.old_fact_id)]);
  return {
    shareable: newer?.visibility === 'world' && older?.visibility === 'world',
    proposal: {
      id: row.id, source_id: row.source_id, page_slug: newer?.entity_slug ?? older?.entity_slug ?? '', status: row.status, p_supersede: row.p_supersede,
      new_fact: side(row.new_fact_id, newer), old_fact: side(row.old_fact_id, older),
      created_at: row.created_at, acted_at: row.decided_at, acted_by: null, acted_via: null,
    },
  };
}

/** Queue one event for each proposal to every matching sink. Returns how many deliveries were queued. */
export async function emitFactProposalEvent(engine: BrainEngine, event: FactProposalEvent, ids: readonly number[],
  opts: { actor?: ProposalActor; sinks?: SinkConfig[]; log?: (line: string) => void } = {}): Promise<number> {
  const log = opts.log ?? ((line: string) => console.error(line));
  try {
    if (ids.length === 0) return 0;
    const sinks = (opts.sinks ?? (await loadSinks(engine)).sinks).filter(sink => sinkWantsEvent(sink, event));
    if (sinks.length === 0) return 0;
    let queued = 0;
    for (const id of ids) {
      const read = await readFactProposal(engine, id);
      if (!read?.shareable) continue;
      const payload: FactProposalEventPayload = { event, occurred_at: new Date().toISOString(),
        fact_proposal: { ...read.proposal, acted_by: opts.actor?.by ?? null, acted_via: opts.actor?.via ?? null } };
      for (const sink of sinks) {
        if (!factFilterMatches(sink.filter, read.proposal)) continue;
        if (await enqueue(engine, { sink: sink.name, event, subject: factProposalSubject(id), payload: payload as unknown as Record<string, unknown> })) queued++;
      }
    }
    if (queued > 0) kickDispatcher();
    return queued;
  } catch (error) {
    log(`[notify] could not queue ${event} for fact proposal(s) ${ids.join(', ')}: ${error instanceof Error ? error.message : String(error)}`);
    return 0;
  }
}

/** Queue the event of a decided status; nothing for `pending`, `refused` and the like. */
export async function emitFactProposalDecision(engine: BrainEngine, id: number, status: string, actor?: ProposalActor): Promise<number> {
  const event = EVENT_OF_STATUS[status];
  return event ? emitFactProposalEvent(engine, event, [id], actor ? { actor } : {}) : 0;
}
