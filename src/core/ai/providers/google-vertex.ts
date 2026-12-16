/**
 * Google Vertex AI (`vertex:<model>`): the same Gemini models as the `google`
 * recipe, reached through `aiplatform.googleapis.com` and authorized with
 * Application Default Credentials (the metadata server on Cloud Run / GKE /
 * GCE, `GOOGLE_APPLICATION_CREDENTIALS`, or `gcloud auth application-default
 * login`). No API key is stored: the SDK mints short-lived OAuth tokens.
 *
 * The gateway's embedding, expansion and chat switches all build their client
 * here, so project/location resolution and the missing-project error live in
 * one place. The SDK factory itself is passed in by gateway.ts, the only module
 * allowed to import provider SDKs at runtime (check:ai-sdk-importers).
 */
import type { GoogleVertexProvider } from '@ai-sdk/google-vertex';
import { AIConfigError } from '../errors.ts';
import type { Recipe } from '../types.ts';

/** Env names the vertex recipe reads (also listed in its `auth_env`). */
export const VERTEX_PROJECT_ENV = 'GOOGLE_VERTEX_PROJECT';
export const VERTEX_LOCATION_ENV = 'GOOGLE_VERTEX_LOCATION';

/**
 * Used when `GOOGLE_VERTEX_LOCATION` is unset. The global endpoint serves every
 * Gemini model; set a multi-region (`eu`, `us`) or a region to keep processing
 * there (not every region serves every model).
 */
export const DEFAULT_VERTEX_LOCATION = 'global';

/** Where Vertex requests go. Credentials are not part of it: ADC supplies them. */
export interface VertexSettings {
  project: string;
  location: string;
}

/** Project and location from the gateway env snapshot; throws when no project is set. */
export function resolveVertexSettings(
  env: Readonly<Record<string, string | undefined>>,
  recipe?: Pick<Recipe, 'setup_hint'>,
): VertexSettings {
  const project = env[VERTEX_PROJECT_ENV]?.trim();
  if (!project) {
    throw new AIConfigError(
      `Google Vertex AI requires ${VERTEX_PROJECT_ENV} (the Google Cloud project to bill and run in).`,
      recipe?.setup_hint,
    );
  }
  const location = env[VERTEX_LOCATION_ENV]?.trim() || DEFAULT_VERTEX_LOCATION;
  return { project, location };
}

/** Builds the SDK provider for resolved settings: the SDK's `createVertex` (ADC) in production. */
export type VertexProviderFactory = (settings: VertexSettings) => GoogleVertexProvider;

let testFactory: VertexProviderFactory | null = null;

/**
 * Test-only seam: tests route requests to a local server and supply a fake
 * auth client (no ADC, no network). Pass `null` to restore the SDK factory.
 */
export function __setVertexProviderFactoryForTests(next: VertexProviderFactory | null): void {
  testFactory = next;
}

/** A Vertex provider for `env`'s project and location, built by `create` (ADC-authorized). */
export function createVertexClient(
  recipe: Pick<Recipe, 'setup_hint'>,
  env: Readonly<Record<string, string | undefined>>,
  create: VertexProviderFactory,
): GoogleVertexProvider {
  return (testFactory ?? create)(resolveVertexSettings(env, recipe));
}
