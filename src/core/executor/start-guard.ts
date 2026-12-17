/**
 * The one check every background component makes before it starts: does the
 * configured executor let this process run a worker, supervisor or autopilot
 * daemon? Minions always does. An executor that runs the work elsewhere
 * refuses, so the same work never runs in two places.
 */
import type { BrainEngine } from '../engine.ts';
import { ExecutorConfigError } from './config.ts';
import { recurringSchedulerFor } from './registry.ts';
import type { ExecutorComponent, ExecutorRefusal } from './types.ts';

/** null when the component may start; otherwise the refusal (also for an invalid `jobs.executor`). */
export async function executorStartRefusal(engine: BrainEngine, component: ExecutorComponent): Promise<ExecutorRefusal | null> {
  try {
    return (await recurringSchedulerFor(engine)).refuseStart(component);
  } catch (e) {
    if (!(e instanceof ExecutorConfigError)) throw e;
    return { code: e.code, message: e.message, fix: `Set a known executor: gbrain config set jobs.executor ${e.known[0] ?? 'minions'}` };
  }
}

/** CLI form: prints the refusal to stderr and exits 2 when the component may not start. */
export async function exitIfExecutorRefusesStart(engine: BrainEngine, component: ExecutorComponent, json = false): Promise<void> {
  const refusal = await executorStartRefusal(engine, component);
  if (!refusal) return;
  if (json) console.log(JSON.stringify({ event: 'refused', component, ...refusal }));
  else console.error(`[${component}] not started: ${refusal.message}\n  fix: ${refusal.fix}`);
  process.exit(2);
}
