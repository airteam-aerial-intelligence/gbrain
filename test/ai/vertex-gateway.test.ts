/**
 * `vertex:` routes through the gateway: chat and embedding requests reach the
 * Vertex REST paths for the configured project and location with an OAuth
 * bearer token and no API key. A local HTTP server stands in for Vertex and a
 * fake auth client stands in for Application Default Credentials, so the real
 * AI SDK request is exercised with no credentials and no network.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { createVertex } from '@ai-sdk/google-vertex';
import { chat, configureGateway, embed, resetGateway } from '../../src/core/ai/gateway.ts';
import { __setVertexProviderFactoryForTests, type VertexSettings } from '../../src/core/ai/providers/google-vertex.ts';
import { AIConfigError } from '../../src/core/ai/errors.ts';

interface SeenRequest {
  path: string;
  authorization: string | null;
  apiKey: string | null;
}

const seen: SeenRequest[] = [];
const built: VertexSettings[] = [];
let server: ReturnType<typeof Bun.serve>;

/** Stands in for ADC: GoogleAuth returns an injected authClient from getClient(). */
const fakeAuthClient = { getAccessToken: async () => ({ token: 'test-adc-token' }) };

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      seen.push({ path: url.pathname, authorization: req.headers.get('authorization'), apiKey: req.headers.get('x-goog-api-key') });
      if (url.pathname.endsWith(':generateContent')) {
        return Response.json({
          candidates: [{ content: { role: 'model', parts: [{ text: 'from vertex' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
        });
      }
      if (url.pathname.endsWith(':embedContent')) {
        return Response.json({ embedding: { values: [0.6, 0.8, 0] }, usageMetadata: { promptTokenCount: 1 } });
      }
      return new Response('not found', { status: 404 });
    },
  });
  // Same URL layout as the SDK's regional endpoint, rooted at the local server.
  __setVertexProviderFactoryForTests(settings => {
    built.push(settings);
    return createVertex({
      ...settings,
      baseURL: `http://127.0.0.1:${server.port}/v1beta1/projects/${settings.project}/locations/${settings.location}/publishers/google`,
      googleAuthOptions: { authClient: fakeAuthClient as never },
    });
  });
});

afterAll(() => {
  __setVertexProviderFactoryForTests(null);
  server.stop(true);
});

afterEach(() => {
  seen.length = 0;
  built.length = 0;
  resetGateway();
});

const env = { GOOGLE_VERTEX_PROJECT: 'acme-example', GOOGLE_VERTEX_LOCATION: 'europe-west3' };
const base = '/v1beta1/projects/acme-example/locations/europe-west3/publishers/google/models';

describe('vertex gateway routes', () => {
  test('chat posts generateContent with a bearer token and no API key', async () => {
    configureGateway({ chat_model: 'vertex:gemini-3.8-flash', env });
    const result = await chat({ model: 'vertex:gemini-3.8-flash', messages: [{ role: 'user', content: 'ping' }], maxTokens: 16 });
    expect(result.text).toBe('from vertex');
    expect(built).toEqual([{ project: 'acme-example', location: 'europe-west3' }]);
    expect(seen).toEqual([{ path: `${base}/gemini-3.8-flash:generateContent`, authorization: 'Bearer test-adc-token', apiKey: null }]);
  });

  test('embedding posts embedContent per value (gemini-embedding-2) with the bearer token', async () => {
    configureGateway({ embedding_model: 'vertex:gemini-embedding-2', embedding_dimensions: 3, env });
    const vectors = await embed(['hello', 'world'], { inputType: 'document' });
    for (const v of vectors) expect(Array.from(v).map(x => Math.round(x * 10) / 10)).toEqual([0.6, 0.8, 0]);
    expect(seen).toHaveLength(2);
    for (const r of seen) {
      expect(r).toEqual({ path: `${base}/gemini-embedding-2:embedContent`, authorization: 'Bearer test-adc-token', apiKey: null });
    }
  });

  test('a missing project fails as a config error before any request', async () => {
    configureGateway({ chat_model: 'vertex:gemini-3.8-flash', env: {} });
    await expect(chat({ model: 'vertex:gemini-3.8-flash', messages: [{ role: 'user', content: 'ping' }], maxTokens: 16 }))
      .rejects.toBeInstanceOf(AIConfigError);
    expect(seen).toHaveLength(0);
  });
});
