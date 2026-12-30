/**
 * An `llm:anthropic:<model>` decide provider asks Anthropic to enforce the
 * answer format (`output_config.format`), so a slot can be turned on with it.
 * The request goes through the real SDK with a stub fetch: no network, no key.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createAnthropic } from '@ai-sdk/anthropic';
import { generateText } from 'ai';
import { chat, configureGateway, resetGateway, __setGenerateTextTransportForTests } from '../../src/core/ai/gateway.ts';
import { CONFLICT_INSTRUCTIONS, CONFLICT_OPTIONS } from '../../src/core/ai/decide/conflict.ts';
import { readDecideConfig } from '../../src/core/ai/decide/config.ts';
import { packShape } from '../../src/core/ai/decide/pack.ts';
import { resolveSlotPolicy } from '../../src/core/ai/decide/policy.ts';
import { buildLlmPrompt, llmAnswerRequest, llmCapability, parseLlmReply } from '../../src/core/ai/decide/providers/llm-structured.ts';
import { DecideError, type DecideQuestion } from '../../src/core/ai/decide/types.ts';

const HAIKU = 'anthropic:claude-haiku-5-5';
const choice: DecideQuestion = { id: 'conflict:0', kind: 'choice', instructions: CONFLICT_INSTRUCTIONS, options: { ...CONFLICT_OPTIONS } };
const noul: DecideQuestion = { id: 'n', kind: 'noul', instructions: 'Does it hold?' };
const score: DecideQuestion = { id: 's', kind: 'score', instructions: 'How strong?', levels: ['none', 'some', 'full'] };
const REPLY = JSON.stringify({ answers: [
  { id: 'conflict:0', type: 'choice', choice: 'supersede', confidence: 0.9, probabilities: [
    { label: 'duplicate', probability: 0.02 }, { label: 'supersede', probability: 0.9 }, { label: 'independent', probability: 0.08 }] },
] });

afterEach(() => {
  __setGenerateTextTransportForTests(null);
  resetGateway();
});

/** Runs chat() through the real SDK and returns the body Anthropic would receive. */
async function sentBody(opts: Omit<Parameters<typeof chat>[0], 'messages'>, model = 'claude-haiku-5-5') {
  let sent: Record<string, any> = {};
  const anthropic = createAnthropic({
    apiKey: 'test-key-not-real',
    fetch: (async (_url: RequestInfo | URL, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body));
      return Response.json({ id: 'msg_test', type: 'message', role: 'assistant', model, stop_reason: 'end_turn',
        content: [{ type: 'text', text: REPLY }], usage: { input_tokens: 3, output_tokens: 1 } });
    }) as typeof fetch,
  });
  configureGateway({ chat_model: `anthropic:${model}`, env: { ANTHROPIC_API_KEY: 'test-key-not-real' } });
  __setGenerateTextTransportForTests(((args: any) => generateText({ ...args, model: anthropic(model) })) as never);
  const reply = await chat({ ...opts, model: `anthropic:${model}`, messages: [{ role: 'user', content: buildLlmPrompt({ fact: 'x' }, [choice]) }] });
  return { sent, reply };
}

/** Every object schema in the tree. */
function objects(node: unknown): Array<Record<string, any>> {
  if (Array.isArray(node)) return node.flatMap(objects);
  if (!node || typeof node !== 'object') return [];
  const here = (node as { type?: unknown }).type === 'object' ? [node as Record<string, any>] : [];
  return [...here, ...Object.values(node).flatMap(objects)];
}

describe('llm:anthropic answers are enforced by Anthropic', () => {
  test('a listed model or its alias is native; an unlisted id and other native vendors stay prompted', () => {
    expect(llmCapability(`llm:${HAIKU}`)).toBe('native');
    expect(llmCapability('llm:anthropic:claude-haiku-4-5')).toBe('native');
    expect(llmCapability('llm:anthropic:claude-opus-4-0')).toBe('prompted');
    expect(llmCapability('llm:openai:gpt-4o-mini')).toBe('prompted');
    expect(llmCapability('llm:ollama:qwen3:8b')).toBe('structured');
  });

  test('the request carries a closed schema, no sampling parameter, and thinking off; the reply parses', async () => {
    const { sent, reply } = await sentBody({ ...llmAnswerRequest('native', [choice]), temperature: 0 });
    const format = sent.output_config.format;
    expect(format.type).toBe('json_schema');
    const all = objects(format.schema);
    expect(all.length).toBeGreaterThan(4);
    for (const o of all) {
      expect(o.additionalProperties).toBe(false);
      expect(o.required).toEqual(Object.keys(o.properties));
      expect(Object.keys(o.properties).length).toBeGreaterThan(0);
    }
    expect(sent.thinking).toEqual({ type: 'disabled' });
    expect(sent.temperature).toBeUndefined();
    expect(sent.tools).toBeUndefined();
    expect(parseLlmReply(reply.text, [choice])).toEqual({ 'conflict:0': {
      kind: 'choice', choice: 'supersede', confidence: 0.9, probabilities: { duplicate: 0.02, supersede: 0.9, independent: 0.08 } } });
  });

  test('a caller that does not ask for the native schema sends Anthropic none', async () => {
    const { sent } = await sentBody({ responseSchema: { name: 'x', schema: { type: 'object', properties: {} } } });
    expect(sent.output_config?.format).toBeUndefined();
  });

  test('the schema does not depend on the questions, so Anthropic compiles it once', () => {
    expect(llmAnswerRequest('native', [choice]).responseSchema).toEqual(llmAnswerRequest('native', [noul, score]).responseSchema);
  });

  test('the output cap grows with the labels each answer lists', () => {
    const cap = (qs: DecideQuestion[]) => llmAnswerRequest('native', qs).maxTokens;
    expect(cap([choice]) - cap([noul])).toBe(3 * 48);
    expect(llmAnswerRequest('structured', [choice]).maxTokens).toBe(160);
  });
});

describe('the list form of a reply', () => {
  test('every answer kind reads the same as the map form', () => {
    const list = { answers: [
      { id: 'n', type: 'noul', noul: 0.4 },
      { id: 's', type: 'score', score: 1, confidence: 0.7, probabilities: [{ label: '1', probability: 0.7 }] },
    ] };
    const map = { answers: { n: { type: 'noul', noul: 0.4 }, s: { type: 'score', score: 1, confidence: 0.7, probabilities: { 1: 0.7 } } } };
    expect(parseLlmReply(JSON.stringify(list), [noul, score])).toEqual(parseLlmReply(JSON.stringify(map), [noul, score]));
  });

  const bad: Array<[string, unknown]> = [
    ['a missing question', { answers: [] }],
    ['a repeated id', { answers: [{ id: 'n', type: 'noul', noul: 0.1 }, { id: 'n', type: 'noul', noul: 0.9 }] }],
    ['an answer without an id', { answers: [{ type: 'noul', noul: 0.1 }] }],
    ['a null entry', { answers: [null] }],
    ['a probability above 1', { answers: [{ id: 'n', type: 'noul', noul: 1.5 }] }],
  ];
  for (const [name, reply] of bad) {
    test(`${name} is refused`, () => {
      expect(() => parseLlmReply(JSON.stringify(reply), [noul])).toThrow(DecideError);
    });
  }

  test('a repeated label is refused', () => {
    const p = [{ label: 'supersede', probability: 0.9 }, { label: 'supersede', probability: 0.1 }];
    expect(() => parseLlmReply(JSON.stringify({ answers: [{ id: 'conflict:0', type: 'choice', choice: 'supersede', confidence: 0.9, probabilities: p }] }), [choice])).toThrow(DecideError);
  });
});

describe('the conflict slot on Haiku', () => {
  const policy = (extra: Record<string, string>) => resolveSlotPolicy({
    cfg: readDecideConfig({ 'decide.slots.conflict.provider': `llm:${HAIKU}`, 'decide.slots.conflict.mode': 'on', ...extra }),
    slot: 'conflict', callSite: 'sweep', packShape: packShape('conflict'), calibrations: [], hasTypesafeKey: false,
  } as Parameters<typeof resolveSlotPolicy>[0]);

  test('is no longer refused for its answer format; it still needs a calibration or a threshold', () => {
    expect(policy({}).inactive).toBe('no_calibration');
    expect(policy({ 'decide.slots.conflict.threshold': '0.6' }).effective).toBe('on');
  });

  test('an unlisted Claude id is still refused', () => {
    expect(policy({ 'decide.slots.conflict.provider': 'llm:anthropic:claude-opus-4-0', 'decide.slots.conflict.threshold': '0.6' }).inactive).toBe('llm_capability');
  });
});
