// The SDK runs in an isolated worker with only the explicitly supplied credential.
import { parentPort, workerData } from 'node:worker_threads';
const { model, context, settings, onPayload, onResponse } = workerData;
const origin = new URL(model.baseUrl).origin;
const nativeFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== origin) throw new Error('Custom API origin changed.');
  const response = await nativeFetch(input, { ...init, redirect: 'error' });
  if (response.ok || !workerData.probe) return response;
  // Never forward an upstream error document that might repeat a credential.
  await response.body?.cancel();
  return new Response(null, { status: response.status });
};
// SDK options include hooks owned by the session on the main thread.
const hook = (name, value) => new Promise(resolve => {
  parentPort.once('message', resolve);
  parentPort.postMessage({ hook: name, value });
});
if (onPayload || model.api === 'google-generative-ai' || model.api === 'anthropic-messages' && settings.reasoning) settings.onPayload = async payload => {
  // Extended thinking requires at least 1024 tokens, plus room for visible output.
  // Adaptive thinking has no numeric budget.
  if (model.api === 'anthropic-messages' && payload.thinking?.type === 'enabled') {
    if (payload.max_tokens <= 1024) throw new Error('Anthropic extended thinking needs more than 1024 output tokens.');
    payload.thinking.budget_tokens = Math.min(payload.max_tokens - 1, Math.max(1024, payload.thinking.budget_tokens));
  }
  // Preserve Pi's model-specific Gemini defaults (e.g. 512 min for 2.5 Flash-Lite, 32768 high for 2.5 Pro)
  // while resolving dynamic (-1) relay aliases, avoiding unsupported thinkingBudget: 0 on 2.5 Pro,
  // and ensuring the budget fits below maxOutputTokens.
  const thinking = payload.config?.thinkingConfig;
  if (model.api === 'google-generative-ai' && typeof thinking?.thinkingBudget === 'number') {
    if (thinking.thinkingBudget === 0 && model.id.includes('2.5-pro')) {
      delete payload.config.thinkingConfig;
    } else if (settings.reasoning) {
      const min = model.id.includes('2.5-flash-lite') ? 512 : model.id.includes('2.5-pro') ? 128 : 1;
      if (thinking.thinkingBudget === -1) {
        thinking.thinkingBudget = { minimal: Math.max(min, 128), low: 2048, medium: 8192, high: 24576 }[settings.reasoning] ?? Math.max(min, 128);
      }
      const maxOut = payload.config?.maxOutputTokens;
      if (typeof maxOut === 'number') {
        if (maxOut <= min) throw new Error(`Gemini thinking needs more than ${min} output tokens.`);
        thinking.thinkingBudget = Math.min(maxOut - 1, Math.max(min, thinking.thinkingBudget));
      }
    }
  }
  return onPayload ? await hook('payload', payload) ?? payload : payload;
};
if (onResponse) settings.onResponse = value => hook('response', value);
const { AssistantMessageEventStream, streamSimple } = await import('@mariozechner/pi-ai');
// Convert each event at synchronous provider push time (inside the lazy-loaded inner stream too) so we avoid
// cloning the full accumulated partial reply on every chunk while still capturing initial block state (such as
// OpenAI Responses output_item.added arguments) before subsequent synchronous deltas mutate Pi's partial object.
const compacted = new WeakSet();
let lastMetaKey = '';
const partialMeta = partial => {
  if (!partial) return undefined;
  const u = partial.usage;
  const key = `${partial.responseId ?? ''}\0${partial.responseModel ?? ''}\0${partial.stopReason ?? ''}\0${u?.input ?? 0}\0${u?.output ?? 0}\0${u?.cacheRead ?? 0}\0${u?.cacheWrite ?? 0}\0${u?.totalTokens ?? 0}`;
  if (key === lastMetaKey) return undefined;
  lastMetaKey = key;
  return {
    ...(partial.responseId !== undefined ? { responseId: partial.responseId } : {}),
    ...(partial.responseModel !== undefined ? { responseModel: partial.responseModel } : {}),
    ...(partial.stopReason !== undefined ? { stopReason: partial.stopReason } : {}),
    ...(u ? { usage: u } : {}),
  };
};
const compact = event => {
  if (!event || typeof event !== 'object' || compacted.has(event)) return event;
  let next = event;
  if (event.type === 'start') {
    partialMeta(event.partial);
    next = { type: 'start', partial: { ...event.partial, content: [] } };
  } else if (event.type === 'text_delta' || event.type === 'thinking_delta') {
    const block = event.partial?.content[event.contentIndex];
    const meta = partialMeta(event.partial);
    next = {
      type: event.type, contentIndex: event.contentIndex, delta: event.delta,
      ...(block?.textSignature ? { textSignature: block.textSignature } : {}),
      ...(block?.thinkingSignature ? { thinkingSignature: block.thinkingSignature } : {}),
      ...(block?.redacted ? { redacted: block.redacted } : {}),
      ...(meta ? { meta } : {}),
    };
  } else if (event.type === 'toolcall_delta') {
    const block = event.partial?.content[event.contentIndex];
    const meta = partialMeta(event.partial);
    next = {
      type: 'toolcall_delta', contentIndex: event.contentIndex, delta: event.delta,
      ...(block?.id ? { id: block.id } : {}), ...(block?.name ? { name: block.name } : {}),
      ...(block?.thoughtSignature ? { thoughtSignature: block.thoughtSignature } : {}),
      ...(meta ? { meta } : {}),
    };
  } else if (event.type === 'text_start' || event.type === 'thinking_start') {
    const block = event.partial?.content[event.contentIndex];
    const meta = partialMeta(event.partial);
    next = {
      type: event.type, contentIndex: event.contentIndex,
      ...(block ? { block: { ...block } } : {}),
      ...(meta ? { meta } : {}),
    };
  } else if (event.type === 'toolcall_start') {
    const block = event.partial?.content[event.contentIndex];
    const meta = partialMeta(event.partial);
    const initialJson = typeof block?.partialJson === 'string'
      ? block.partialJson
      : typeof block?.partialArgs === 'string' ? block.partialArgs : '';
    next = {
      type: 'toolcall_start', contentIndex: event.contentIndex, initialJson,
      block: {
        type: 'toolCall', id: block?.id ?? '', name: block?.name ?? '', arguments: { ...(block?.arguments ?? {}) },
        ...(block?.thoughtSignature ? { thoughtSignature: block.thoughtSignature } : {}),
      },
      ...(meta ? { meta } : {}),
    };
  } else if (event.type === 'text_end' || event.type === 'thinking_end') {
    const block = event.partial?.content[event.contentIndex];
    const meta = partialMeta(event.partial);
    next = {
      type: event.type, contentIndex: event.contentIndex, content: event.content,
      block: block ? { ...block } : block,
      ...(meta ? { meta } : {}),
    };
  } else if (event.type === 'toolcall_end') {
    const meta = partialMeta(event.partial);
    next = { type: 'toolcall_end', contentIndex: event.contentIndex, toolCall: { ...event.toolCall }, ...(meta ? { meta } : {}) };
  }
  compacted.add(next);
  return next;
};
const originalPush = AssistantMessageEventStream.prototype.push;
AssistantMessageEventStream.prototype.push = function (event) {
  return originalPush.call(this, compact(event));
};
for await (const event of streamSimple(model, context, settings)) parentPort.postMessage(event);
parentPort.close();
