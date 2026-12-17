**An external executor (carrier) can run a brain's background work: `jobs.executor = external` (airteam fork).**

<!-- behavior-change: external_executor_mode_airteam -->

### Added
- `jobs.executor = external`: no worker, supervisor or autopilot starts, job submission refuses with `executor_external`, and work signals go to the `gbrain_events` outbox (migration v353, 7-day retention).
- Operations for the executor: `list_maintenance_phases` (read), `run_maintenance`, `plan_maintenance`, `submit_maintenance_result`, `list_events` (scope `executor`), the `executor` scope and grant profile, `X-Carrier-Run-Id` audit, the optional signed wake push, the `external_executor` doctor check, and the `ingest` maintenance phase that writes queued `POST /ingest` captures.
- Error envelopes may carry `retry_after_ms` (first used by `maintenance_busy`).
- Docs: [docs/guides/external-executor.md](docs/guides/external-executor.md).
