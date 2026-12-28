**`run_maintenance` file phases now run on the named source's own checkout (airteam fork).**

### Fixed
- `run_maintenance` with a phase that reads files (`lint`, `backlinks`, `extract`, ...) uses the source's `local_path`. Before, it only looked at `sync.repo_path`, so a brain whose default source has a `local_path` skipped these phases with `no_brain_dir`. The default source still falls back to `sync.repo_path`; any other source without a checkout skips them, even when `sync.repo_path` is set.
