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
if (onPayload || model.api === 'anthropic-messages' && settings.reasoning) settings.onPayload = async payload => {
  // Extended thinking requires at least 1024 tokens, plus room for visible output.
  // Adaptive thinking has no numeric budget.
  if (model.api === 'anthropic-messages' && payload.thinking?.type === 'enabled') {
    if (payload.max_tokens <= 1024) throw new Error('Anthropic extended thinking needs more than 1024 output tokens.');
    payload.thinking.budget_tokens = Math.min(payload.max_tokens - 1, Math.max(1024, payload.thinking.budget_tokens));
  }
  return onPayload ? await hook('payload', payload) ?? payload : payload;
};
if (onResponse) settings.onResponse = value => hook('response', value);
const { streamSimple } = await import('@mariozechner/pi-ai');
for await (const event of streamSimple(model, context, settings)) parentPort.postMessage(event);
parentPort.close();
