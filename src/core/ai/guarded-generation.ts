import { invokeAI, sdkInvocationUsage, hasAIInvocationGuard, hasAIInvocationObservers, hasAIInvocationPreflightOnly, preflightRetries, type AIInvocation } from './invocation-guard.ts';
import { resolveChatContextTokens } from './model-resolver.ts';
import { assertModelAllowed } from './model-deny.ts';
import { estimateChatInputTokens, type ChatInputEstimateOpts } from './chat-input-estimate.ts';
import { readSpendHook } from '../spend-hook/setting.ts';

/** `input`: the request (system, messages, tools), for the size the spending hook is told. */
export function chatInvocation(operation: string, model: string, maxOutputTokens: number, input?: { system?: unknown; messages?: ChatInputEstimateOpts['messages']; tools?: ChatInputEstimateOpts['tools'] }): AIInvocation {
  let maxInputTokens: number | undefined;
  try { maxInputTokens = resolveChatContextTokens(model); } catch { /* finite admission refuses an unknown maximum */ }
  const system = (input?.system as { content?: unknown } | undefined)?.content ?? input?.system;
  return { operation, kind: 'chat', model, maxInputTokens, maxOutputTokens,
    ...(input ? { estimatedInputTokens: estimateChatInputTokens({ messages: input.messages, tools: input.tools, system: typeof system === 'string' ? system : undefined }) } : {}) };
}

/** Each SDK attempt has its own durable hold; local calls keep SDK retries. */
export function createGuardedGeneration(defaultMaxOutputTokens: () => number, operation = 'gateway.generate') {
  return async function guardedGeneration<T>(model: string, transport: (opts: any) => Promise<T>, opts: any, ttl?: AIInvocation['cacheWriteTtl']): Promise<T> {
    if (!hasAIInvocationGuard()) {
      if (!hasAIInvocationObservers() && !hasAIInvocationPreflightOnly() && !readSpendHook()) {
        // Airteam fork: this branch skips invokeAI, so check the model ban here; the
        // others reach invokeAI, which refuses it as an observed `refused` call.
        assertModelAllowed(model, operation);
        return transport(opts);
      }
      // Observed, only checked, or with a spending hook, but unguarded: the transport sees the caller's options unchanged (SDK retries, token defaults).
      // The cache-write TTL lets the usage observer price 1h cache writes at their own rate in chat_usage_log.
      const call = { ...chatInvocation(operation, model, opts.maxOutputTokens ?? defaultMaxOutputTokens(), opts),
        cacheWriteTtl: ttl ?? opts.providerOptions?.anthropic?.cacheControl?.ttl ?? '5m' };
      return invokeAI(call, () => transport(hasAIInvocationPreflightOnly() ? { ...opts, model: preflightRetries(opts.model, call) } : opts), sdkInvocationUsage);
    }
    const maxOutputTokens = opts.maxOutputTokens ?? defaultMaxOutputTokens();
    return invokeAI({ ...chatInvocation(operation, model, maxOutputTokens, opts),
      cacheWriteTtl: ttl ?? opts.providerOptions?.anthropic?.cacheControl?.ttl ?? '5m' },
      () => transport({ ...opts, maxOutputTokens, maxRetries: 0 }), sdkInvocationUsage);
  };
}
