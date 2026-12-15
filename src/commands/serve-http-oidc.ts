/**
 * External OIDC authorization server for `gbrain serve --http` (docs/mcp/EXTERNAL_OIDC.md). Off unless
 * GBRAIN_OIDC_CONFIG is set; with it unset nothing here is mounted and no request takes a different path.
 *
 * Airteam fork wiring on top of upstream's OIDC library (src/core/oidc/: config parsing, SSRF-guarded discovery,
 * JWS and claim validation, group matching). Upstream ships that library unwired; this module connects it:
 *
 * - Startup: the configuration is validated and every mapped client must exist (fail closed: serve refuses to start).
 * - /mcp: a JWT whose `iss` is the configured issuer is validated against the issuer's keys and mapped to a client;
 *   every other bearer token is verified exactly as before. The mapped client's live grant applies through
 *   GBrainOAuthProvider.verifyMappedClient, the same projection the client's own tokens get.
 * - Discovery: the protected-resource metadata names the external issuer first, so MCP clients log in there. The
 *   issuer is named as itself, never behind a gbrain-hosted alias: MCP clients check the RFC 9207 `iss` of the
 *   authorization response against the issuer they discovered, so an alias breaks every IdP that sends `iss`.
 * The owner dashboard, owner consent and the bootstrap credential are never federated.
 */
import type { Express, NextFunction, Request, Response, RequestHandler } from 'express';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { OAuthTokenVerifier } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import { InsufficientScopeError, ServerError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { parseOidcConfigJson, normalizeOidcRawConfig, type OidcConfig } from '../core/oidc/config.ts';
import { OidcAccessDeniedError, OidcConfigError, OidcProviderUnavailableError } from '../core/oidc/errors.ts';
import { OidcDiscoveryCache, type OidcHttpsFetchFn } from '../core/oidc/discovery.ts';
import { parseUnverifiedJwt } from '../core/oidc/jwt.ts';
import { ExternalOidcVerifier } from '../core/oidc/verifier.ts';
import type { GBrainOAuthProvider, MappedOidcIdentity, SqlQuery } from '../core/oauth-provider.ts';
import { parseScopeString } from '../core/scope.ts';
import type { ServeHttpContext } from './serve-http.ts';

export const OIDC_CONFIG_ENV = 'GBRAIN_OIDC_CONFIG';

export interface ExternalOidc {
  config: OidcConfig;
  verifier: ExternalOidcVerifier;
  discovery: OidcDiscoveryCache;
}

export interface ExternalOidcOptions {
  /** Test seam: replaces the SSRF-guarded pinned HTTPS fetch. */
  fetchHttps?: OidcHttpsFetchFn;
  now?: () => number;
  log?: (line: string) => void;
  /** gbrain's own issuer; an external issuer on the same origin is refused. */
  ownIssuerUrl?: URL;
}

function configError(message: string): OidcConfigError {
  return new OidcConfigError('oidc_invalid_config', `${OIDC_CONFIG_ENV}: ${message} (docs/mcp/EXTERNAL_OIDC.md)`);
}

/**
 * GBRAIN_OIDC_CONFIG: inline JSON (starts with `{`) or the path of a JSON file. Unset or empty = null (the feature
 * is off). Anything unreadable or invalid throws OidcConfigError.
 */
export function loadOidcConfig(env: Record<string, string | undefined>, mcpResourceUrl: URL, ownIssuerUrl?: URL,
  readFile: (path: string) => string = path => readFileSync(path, 'utf8')): OidcConfig | null {
  const value = normalizeOidcRawConfig(env[OIDC_CONFIG_ENV]);
  if (!value) return null;
  let text = value;
  if (!value.startsWith('{')) {
    try { text = readFile(value); } catch (e) { throw configError(`cannot read ${value}: ${e instanceof Error ? e.message : String(e)}`); }
  }
  try {
    return parseOidcConfigJson(text, { mcpResourceUrl, ...(ownIssuerUrl ? { ownIssuerUrl } : {}) });
  } catch (e) {
    if (e instanceof OidcConfigError) throw configError(e.message);
    throw e;
  }
}

/** Short stable issuer tag for actor ids: the first 8 hex digits of sha256(issuer). */
export function issuerHash(issuer: string): string {
  return createHash('sha256').update(issuer).digest('hex').slice(0, 8);
}

function strClaim(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : undefined;
}

/** Discovery failures that are misconfiguration (refuse to start), as opposed to an unreachable provider (warn). */
const FATAL_DISCOVERY_CODES = new Set(['oidc_issuer_mismatch', 'oidc_endpoint_origin', 'oidc_invalid_config']);

/**
 * Load GBRAIN_OIDC_CONFIG and check it against the brain. Null when unset. Throws OidcConfigError on any mistake:
 * invalid configuration, a mapped client that does not exist or is deleted, or discovery naming another issuer.
 */
export async function createExternalOidc(sql: SqlQuery, mcpResourceUrl: URL, env: Record<string, string | undefined>, opts: ExternalOidcOptions = {}): Promise<ExternalOidc | null> {
  const config = loadOidcConfig(env, mcpResourceUrl, opts.ownIssuerUrl);
  if (!config) return null;
  const log = opts.log ?? ((line: string) => console.error(line));
  for (const warning of config.warnings) log(`[serve-http] WARNING: external OIDC: ${warning}`);
  for (const clientId of new Set(config.mappings.map(m => m.client))) {
    const rows = await sql`SELECT client_id, scope FROM oauth_clients WHERE client_id = ${clientId} AND (to_jsonb(oauth_clients)->>'deleted_at') IS NULL`;
    if (rows.length === 0) throw configError(`mapped client ${clientId} does not exist or is deleted (register it with gbrain auth register-client, then map its client_id)`);
    if (parseScopeString(String(rows[0].scope ?? '')).includes('admin')) {
      log(`[serve-http] WARNING: external OIDC maps a group to client ${clientId}, which holds the admin scope. Every member of that group gets it.`);
    }
  }
  const discovery = new OidcDiscoveryCache({
    config, ...(opts.fetchHttps ? { fetchHttps: opts.fetchHttps } : {}), ...(opts.now ? { now: opts.now } : {}),
    onDiagnostic: msg => log(`[oidc] ${msg}`),
  });
  const verifier = new ExternalOidcVerifier({
    config, discovery, ...(opts.fetchHttps ? { fetchHttps: opts.fetchHttps } : {}), ...(opts.now ? { now: opts.now } : {}),
    onDiagnostic: msg => log(`[oidc] ${msg}`),
  });
  try {
    await discovery.getMetadata();
  } catch (e) {
    // A document that names another issuer, or endpoints that are not https / not on an allowed origin, is a
    // misconfiguration; an unreachable IdP is not (discovery retries on the first token).
    if (e instanceof OidcConfigError && FATAL_DISCOVERY_CODES.has(e.code)) throw configError(`discovery: ${e.message}`);
    log(`[serve-http] WARNING: external OIDC issuer ${config.issuer} unreachable at startup (${e instanceof Error ? e.message : String(e)}); retrying on the first token.`);
  }
  log(`[serve-http] external OIDC: issuer ${config.issuer}, ${config.mappings.length} mapping(s), audiences ${config.audiences.join(' ')}`);
  return { config, verifier, discovery };
}

/** The /mcp bearer verifier: tokens from the configured issuer go to OIDC, every other token to `base` unchanged. */
export function withExternalOidc(base: OAuthTokenVerifier, oidc: ExternalOidc | null, provider: GBrainOAuthProvider,
  log: (line: string) => void = line => console.error(line)): OAuthTokenVerifier {
  if (!oidc) return base;
  return {
    async verifyAccessToken(token: string) {
      if (!oidc.verifier.claims(token)) return base.verifyAccessToken(token);
      let verified;
      try {
        verified = await oidc.verifier.verifyIdentity(token);
      } catch (e) {
        if (e instanceof OidcAccessDeniedError) {
          log(`[oidc] denied: no mapping matches iss=${e.issuer} subject=${e.subjectKey} groups=${e.groupCount}`);
          throw new InsufficientScopeError('This identity holds no group or role mapped to a gbrain client');
        }
        if (e instanceof OidcProviderUnavailableError || e instanceof OidcConfigError) {
          log(`[oidc] provider unavailable for ${oidc.config.issuer}: ${e.message}`);
          throw new ServerError('External identity provider unavailable');
        }
        throw e;
      }
      // The signature and claims are verified: the payload's email/name are now trustworthy display attribution.
      const payload = parseUnverifiedJwt(token)?.payload ?? {};
      const identity: MappedOidcIdentity = {
        ...verified,
        actor: `oidc:${issuerHash(verified.issuer)}:${verified.subject}`,
        ...(strClaim(payload.email) ?? strClaim(payload.preferred_username) ? { email: strClaim(payload.email) ?? strClaim(payload.preferred_username) } : {}),
        ...(strClaim(payload.name) ? { name: strClaim(payload.name) } : {}),
      };
      return provider.verifyMappedClient(token, identity);
    },
  };
}

/** Protected-resource metadata: the external issuer first, gbrain's own issuer kept after it. */
function prmPatch(oidc: ExternalOidc, prmPath: string): RequestHandler {
  const { config } = oidc;
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method === 'GET' && (req.path === prmPath || req.path === '/.well-known/oauth-protected-resource')) {
      const origJson = res.json.bind(res);
      (res as any).json = (body: any) => {
        if (body && Array.isArray(body.authorization_servers)) {
          body.authorization_servers = [config.issuer, ...body.authorization_servers.filter((s: unknown) => s !== config.issuer)];
          body.scopes_supported = [...config.scopes];
        }
        return origJson(body);
      };
    }
    next();
  };
}

/**
 * Mount the protected-resource metadata patch. Called by mountOAuth before the SDK auth router, so the patch sees the
 * SDK's document. With OIDC off or not advertised, nothing is mounted.
 */
export function mountExternalOidc(app: Express, ctx: ServeHttpContext): void {
  const oidc = ctx.externalOidc;
  if (oidc && oidc.config.advertise) app.use(prmPatch(oidc, new URL(ctx.resourceMetadataUrl).pathname));
}
