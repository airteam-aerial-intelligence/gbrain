/**
 * `gbrain auth create <name> --like <token>`: mint a token born with another active token's grant, so rotating a
 * credential cannot silently drop an axis the operator set long ago (a rotated token minted with the defaults reads
 * takes holders ['world'] only, and every take held by anyone else quietly disappears from its results).
 *
 * Carried as the effective grant reads them (grantFromTokenRow): scopes (a grandfathered NULL stays grandfathered),
 * takes holders, the source grant, the operation allow-list, the read-shared switch, and the min-trust read floor.
 * Explicit flags on the same `auth create` win over the template. Not carried, and named in `notCarried` so the
 * caller prints how to grant them again: a member binding, private pages, private facts (the same rule token
 * rotation follows, #8104). A template whose grant is drifted or malformed is refused: it evaluates deny-all on some
 * axis, and copying that would mint a broken token.
 */
import type { BrainEngine } from '../core/engine.ts';
import { grantFromTokenRow, type GrantSources, type TokenGrantRow } from '../core/grants/model.ts';
import { normalizeTokenScopes } from '../core/legacy-token-scope.ts';
import { TOKEN_ID_RE } from '../core/token-mint.ts';
import { isTrustTier, type TrustTier } from '../core/trust/tier.ts';

export interface LikeTemplate {
  id: string;
  name: string;
  /** undefined = grandfathered full access, as on the template. */
  scopes?: string[];
  takesHolders: string[];
  sources: GrantSources;
  allowedOperations: string[] | null;
  readShared: boolean;
  minTrust?: TrustTier;
  /** Axes the template holds that the new token does not get, each with the command that grants it again. */
  notCarried: string[];
}

type TokenRow = TokenGrantRow & { id: string; name: string; revoked_at?: unknown; member_id?: unknown; min_trust?: unknown };

/** The active token named (or with the id) `ref`. Several active tokens with one name must be told apart by id. */
export async function readLikeTemplate(engine: BrainEngine, ref: string): Promise<LikeTemplate> {
  const byId = TOKEN_ID_RE.test(ref);
  // The engine read is SELECT *, so this works on brains that predate a grant column (grantFromTokenRow reads absent as unset).
  const rows = (await engine.listAccessTokens() as unknown as TokenRow[])
    .filter(r => r.revoked_at == null && (byId ? String(r.id).toLowerCase() === ref.toLowerCase() : r.name === ref));
  if (rows.length === 0) throw new Error(`--like: no active token ${byId ? 'with id' : 'named'} "${ref}". List tokens with gbrain auth list.`);
  if (rows.length > 1) {
    throw new Error(`--like: ${rows.length} active tokens are named "${ref}"; pass the id of the one to copy (ids: ${rows.map(r => String(r.id)).join(', ')}).`);
  }
  const row = rows[0]!;
  const grant = grantFromTokenRow(row);
  if (grant.permissionsMalformed || grant.drift.length > 0) {
    const axes = grant.permissionsMalformed ? 'every axis' : grant.drift.join(', ');
    throw new Error(`--like: token "${row.name}" has a drifted or malformed grant (${axes}) that evaluates deny-all; repair it first with gbrain auth rescope --token "${row.name}" --adopt-permissions, then retry.`);
  }
  const name = String(row.name);
  const notCarried: string[] = [];
  if (row.member_id != null) notCarried.push(`member binding: pass --member <id> on this create (the template is bound to member ${String(row.member_id)})`);
  if (grant.privatePages !== 'none') notCarried.push(`private pages (${grant.privatePages}): gbrain auth rescope --token <new name> --private-pages ${grant.privatePages.replace('_', '-')}`);
  if (grant.privateFacts !== 'none') notCarried.push(`private facts (${grant.privateFacts}): gbrain auth rescope --token <new name> --private-facts ${grant.privateFacts.replace('_', '-')}`);
  const scopes = normalizeTokenScopes(row.scopes);
  return {
    id: String(row.id), name, ...(scopes !== undefined ? { scopes } : {}),
    takesHolders: grant.takesHolders ?? ['world'], sources: grant.sources, allowedOperations: grant.allowedOperations,
    readShared: grant.readShared === true, ...(isTrustTier(row.min_trust) ? { minTrust: row.min_trust } : {}), notCarried,
  };
}

export interface LikeExplicit { takesHolders?: string[]; scopes?: string[]; sources?: GrantSources; readShared?: boolean; minTrust?: TrustTier }
export interface LikeMerged { takesHolders: string[]; scopes?: string[]; sources: GrantSources; allowedOperations: string[] | null; readShared: boolean; minTrust?: TrustTier }

/** The template's grant with every explicitly passed flag winning. An explicit --sources also drops the template's read-shared switch unless --read-shared is passed again. */
export function mergeLikeTemplate(t: LikeTemplate, explicit: LikeExplicit): LikeMerged {
  const scopes = explicit.scopes ?? t.scopes;
  const minTrust = explicit.minTrust ?? t.minTrust;
  return {
    takesHolders: explicit.takesHolders ?? t.takesHolders,
    ...(scopes !== undefined ? { scopes } : {}),
    sources: explicit.sources ?? t.sources,
    allowedOperations: t.allowedOperations,
    readShared: explicit.readShared ?? (explicit.sources ? false : t.readShared),
    ...(minTrust ? { minTrust } : {}),
  };
}

/** `--like` on `auth create`: fail closed on a missing value, like every other value flag there. */
export function parseLikeFlag(rest: string[]): { like?: string; error?: string } {
  const i = rest.indexOf('--like');
  if (i < 0) return {};
  const value = rest[i + 1];
  if (value === undefined || value.startsWith('--')) return { error: 'the like flag requires the name or id of an active token to copy the grant from' };
  return { like: value };
}

type CreateOpts = { takesHolders?: string[]; scopes?: string[]; minTrust?: TrustTier; sources?: string[]; readShared?: boolean; like?: string };

/**
 * The grant `auth create` mints: the explicit flags alone, or with --like the template merged under them. Returns the
 * options to mint with (scopes stay absent for a grandfathered template), the GrantSources and operation allow-list,
 * and report(), which prints where the grant came from and what was not carried.
 */
export async function applyLike<T extends CreateOpts>(engine: BrainEngine, opts: T): Promise<{ opts: T; sources?: GrantSources; allowedOperations: string[] | null; report: () => void }> {
  const explicitSources: GrantSources | undefined = opts.sources ? { kind: 'federated', writeSource: opts.sources[0]!, readSources: opts.sources } : undefined;
  if (!opts.like) return { opts, sources: explicitSources, allowedOperations: null, report: () => {} };
  const template = await readLikeTemplate(engine, opts.like);
  const merged = mergeLikeTemplate(template, { takesHolders: opts.takesHolders, scopes: opts.scopes, sources: explicitSources, readShared: opts.readShared, minTrust: opts.minTrust });
  const next: T = { ...opts, takesHolders: merged.takesHolders, readShared: merged.readShared, minTrust: merged.minTrust };
  if (merged.scopes === undefined) delete next.scopes; else next.scopes = merged.scopes;
  return {
    opts: next, sources: merged.sources.kind === 'default' ? undefined : merged.sources, allowedOperations: merged.allowedOperations,
    report: () => {
      console.log(`Grant copied from token "${template.name}" (${template.id}); flags passed on this command override it.`);
      for (const line of template.notCarried) console.log(`Not carried: ${line}`);
    },
  };
}
