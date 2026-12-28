**`run_maintenance` with phase `sync` now syncs the source it names (airteam fork).**

### Fixed
- `run_maintenance {phase: "sync", source_id}` runs that source's own sync: a connector source (Slack, GitHub, ...) materializes its items, any other source imports its checkout at local HEAD. Before, the call ran the cycle's sync phase on `sync.repo_path` whatever source it named, so a connector source was never synced and a brain without `sync.repo_path` skipped with `no_brain_dir`. A held source lock answers `maintenance_busy`; a source with `config.syncEnabled=false` is skipped.
