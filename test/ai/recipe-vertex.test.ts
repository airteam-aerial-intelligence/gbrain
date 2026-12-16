/**
 * Google Vertex AI recipe (`vertex:<model>`): keyless Gemini through Google
 * Cloud IAM. Pins the settings resolution, that the recipe shares the google
 * recipe's touchpoint data instead of copying it, and that every per-provider
 * table the google route relies on (dims, thinking-off, embedding price,
 * engine eligibility) covers the vertex route too.
 */
import { describe, expect, test } from 'bun:test';
import { getRecipe } from '../../src/core/ai/recipes/index.ts';
import { assertTouchpoint, resolveRecipe } from '../../src/core/ai/model-resolver.ts';
import { dimsProviderOptions } from '../../src/core/ai/dims.ts';
import { thinkingOffControl } from '../../src/core/ai/thinking-off.ts';
import { lookupEmbeddingPrice } from '../../src/core/embedding-pricing.ts';
import { engineProviderProblem } from '../../src/core/ai/engine-gateway.ts';
import { AIConfigError } from '../../src/core/ai/errors.ts';
import {
  DEFAULT_VERTEX_LOCATION,
  VERTEX_LOCATION_ENV,
  VERTEX_PROJECT_ENV,
  resolveVertexSettings,
} from '../../src/core/ai/providers/google-vertex.ts';

describe('resolveVertexSettings', () => {
  test('requires a project', () => {
    expect(() => resolveVertexSettings({})).toThrow(AIConfigError);
    expect(() => resolveVertexSettings({ [VERTEX_PROJECT_ENV]: '  ' })).toThrow(/GOOGLE_VERTEX_PROJECT/);
  });

  test('defaults the location to global and trims values', () => {
    expect(resolveVertexSettings({ [VERTEX_PROJECT_ENV]: ' acme-example ' }))
      .toEqual({ project: 'acme-example', location: DEFAULT_VERTEX_LOCATION });
    expect(resolveVertexSettings({ [VERTEX_PROJECT_ENV]: 'acme-example', [VERTEX_LOCATION_ENV]: 'europe-west3' }))
      .toEqual({ project: 'acme-example', location: 'europe-west3' });
  });
});

describe('vertex recipe', () => {
  const vertex = getRecipe('vertex')!;
  const google = getRecipe('google')!;

  test('is registered as the native Vertex implementation, keyed on the project', () => {
    expect(vertex.implementation).toBe('native-google-vertex');
    expect(vertex.auth_env?.required).toEqual([VERTEX_PROJECT_ENV]);
  });

  test('shares the google touchpoints (one source of truth for models and limits)', () => {
    expect(vertex.touchpoints.embedding).toBe(google.touchpoints.embedding);
    expect(vertex.touchpoints.expansion).toBe(google.touchpoints.expansion);
    expect(vertex.touchpoints.chat).toBe(google.touchpoints.chat);
  });

  test('resolves on embedding, expansion and chat', () => {
    for (const [model, kind] of [
      ['vertex:gemini-embedding-2', 'embedding'],
      ['vertex:gemini-3.5-flash-lite', 'expansion'],
      ['vertex:gemini-3.8-flash', 'chat'],
    ] as const) {
      const { parsed, recipe } = resolveRecipe(model);
      expect(recipe.id).toBe('vertex');
      expect(() => assertTouchpoint(recipe, kind, parsed.modelId)).not.toThrow();
    }
  });
});

describe('per-provider tables cover the vertex route', () => {
  test('forwards outputDimensionality like native-google', () => {
    expect(dimsProviderOptions('native-google-vertex', 'gemini-embedding-2', 1536))
      .toEqual(dimsProviderOptions('native-google', 'gemini-embedding-2', 1536));
  });

  test('turns thinking off exactly like the google route', () => {
    for (const model of ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-4-neon']) {
      expect(thinkingOffControl(`vertex:${model}`)).toEqual(thinkingOffControl(`google:${model}`));
    }
    expect(thinkingOffControl('vertex:gemini-3.8-flash')).toBeDefined();
  });

  test('prices Gemini embeddings at the google rows', () => {
    for (const model of ['gemini-embedding-001', 'gemini-embedding-2']) {
      const vertexPrice = lookupEmbeddingPrice(`vertex:${model}`);
      const googlePrice = lookupEmbeddingPrice(`google:${model}`);
      expect(vertexPrice.kind).toBe('known');
      expect(vertexPrice).toEqual(googlePrice);
    }
  });

  test('is refused as an embedded-engine provider (it authorizes with process ADC)', () => {
    expect(engineProviderProblem('vertex')).toMatch(/Application Default Credentials/);
  });
});
