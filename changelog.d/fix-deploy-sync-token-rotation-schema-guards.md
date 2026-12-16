**Rotating a token no longer silently drops its grant: `gbrain auth create <name> --like <token>` mints the replacement with the old token's grant.**

### Added
- `gbrain auth create <name> --like <token name|id>` copies an active token's scopes, takes holders, source grant, operation allow-list, read-shared switch and min-trust floor; flags passed on the same command win. A member binding, private pages and private facts are not carried, and the command prints how to grant them again. A missing, ambiguous, drifted or malformed template is refused and nothing is minted.
- Container entrypoint: optional `GBRAIN_OWNER_MARKERS_DIR` resets gbrain's ownership markers (`.gbrain-owner*.json`) owned by the container user back to 0600 before start, so a volume permission pass no longer leaves every page write refused (`ownership_record_not_private`). The example serve Deployment sets it.

### Fixed
- `notification_outbox`: when a table of that name already exists with another shape, the first delivery now fails once with the missing columns named, instead of every delivery failing later.
- A guard test fails if any migration or schema file starts defining `notification_outbox` or the take-proposal review columns, which this fork creates on first use, so a merge reconciles the two definitions on purpose.
- Fork CD: after the tag bump on `master`, the deploy workflow fast-forwards the deploy branch to it (never a force push), so every merge to `master` is deployed.
