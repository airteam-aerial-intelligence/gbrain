**Background work goes through executor ports, so another executor can run it; Minions stays the default and nothing changes for it.**

<!-- public-surface: no-behavior-change: internal seam; the minions adapter makes the same queue calls, and the new jobs.executor key defaults to minions -->

### Added
- Executor ports in `src/core/executor/`: `JobExecutor`, `RecurringScheduler` and `WorkSignal`, with Minions as the built-in default adapter. The job operations, `gbrain jobs submit`, webhook and ingest submissions, `gbrain sync trigger`, embedding backfill, the facts-absorb hand-off and autopilot dispatch call the ports instead of the queue.
- `jobs.executor` config key (env `GBRAIN_JOBS_EXECUTOR`), default `minions`. A value no registered executor answers to is refused, and `gbrain jobs work`, `gbrain jobs supervisor start` and the autopilot daemon do not start, instead of silently falling back to Minions.
- `runPhase(engine, phase, ctx)` runs one dream-cycle phase in-process through `runCycle`; the Minions phase handlers are thin wrappers over it.
