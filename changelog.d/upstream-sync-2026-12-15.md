<!-- readme-edit: README.md is upstream's verbatim; it grew upstream between the fork's last sync and this merge -->
**The airteam fork now carries upstream gbrain through 90bbfb930e, and its external OIDC sign-in runs on upstream's OIDC library.**

### Changed
- External OIDC (`GBRAIN_OIDC_CONFIG`) validates tokens with upstream's library: provider requests go through the SSRF-guarded pinned HTTPS client (private addresses need `allowed_private_cidrs`), tokens must carry `iat`, an audience other than gbrain's own `/mcp` URL needs a positive access-token check, and `group_claims` reads top-level claim names only. New optional keys: `required_claims`, `required_scopes`, `require_at_jwt`, `allowed_private_cidrs`, `allowed_endpoint_origins`.
