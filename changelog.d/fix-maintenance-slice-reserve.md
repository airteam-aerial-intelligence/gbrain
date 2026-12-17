**External executor: maintenance phases that keep a deadline reserve now actually run.**

### Fixed
- `run_maintenance` gave each slice a 55-second deadline, shorter than the cycle's 60-second deadline reserve, so `grade_takes`, `calibration_profile`, `propose_takes`, `facts_drain` and other reserve-aware phases saw no time left and skipped on every call. A phase now gets 20 seconds of new work plus the reserve; one call takes at most about 85 seconds.
- A slice is only reported unfinished when the phase actually hit its deadline; key names such as `deadline_hit: false` or `time_budget_ms` no longer make a phase look unfinished, and a spent cost budget ends the phase.
