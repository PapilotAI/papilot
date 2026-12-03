import { Worker } from 'node:worker_threads';
import type { Api, AssistantMessage, Context, Model, SimpleStreamOptions } from '@mariozechner/pi-ai';
import type { WriterApiFormat } from '../../shared.ts';

type Ai = Pick<typeof import('@mariozechner/pi-ai'), 'createAssistantMessageEventStream'>;

// Pi's provider SDKs use global fetch and some also consult the host's credentials.
// Isolate both per request so concurrent built-in providers retain their own settings.
export function customStream(ai: Ai, api: WriterApiFormat, model: Model<Api>, context: Context, options: SimpleStreamOptions = {}, probe = false) {
  const stream = ai.createAssistantMessageEventStream();
  const { signal, onPayload, onResponse } = options;
  // AgentCore also supplies executable tools and callbacks. Only serialize the wire inputs.
  const { temperature, maxTokens, apiKey, cacheRetention, sessionId, headers, timeoutMs,
    maxRetries, maxRetryDelayMs, metadata, reasoning, thinkingBudgets } = options;
  const worker = new Worker(new URL('./custom-stream-worker.mjs', import.meta.url), {
    execArgv: [], env: {}, workerData: {
      model: { ...model, api }, probe, context: {
        systemPrompt: context.systemPrompt, messages: context.messages,
        tools: context.tools?.map(({ name, description, parameters }) => ({ name, description, parameters })),
      },
      settings: { temperature, maxTokens, apiKey, cacheRetention, sessionId, headers, timeoutMs,
        maxRetries, maxRetryDelayMs, metadata, reasoning, thinkingBudgets, transport: 'sse' },
      onPayload: Boolean(onPayload), onResponse: Boolean(onResponse),
    },
  });
  let finished = false;
  const fail = (aborted: boolean, message: string) => {
    if (finished) return;
    finished = true;
    const reason = aborted ? 'aborted' : 'error';
    const error: AssistantMessage = {
      role: 'assistant', api, provider: model.provider, model: model.id, content: [],
      stopReason: reason, errorMessage: message, timestamp: Date.now(),
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    stream.push({ type: 'error', reason, error });
    void worker.terminate();
  };
  const abort = () => fail(true, 'Request cancelled.');
  worker.on('message', async msg => {
    if (finished) return;
    try {
      if (msg.hook) {
        const value = msg.hook === 'payload' ? await onPayload?.(msg.value, model) : await onResponse?.(msg.value, model);
        if (!finished) worker.postMessage(value);
      } else {
        finished = msg.type === 'done' || msg.type === 'error';
        stream.push(msg);
      }
    } catch (err) { fail(false, err instanceof Error ? err.message : 'Custom API request failed.'); }
  });
  worker.on('error', err => fail(false, err.message));
  worker.on('exit', () => {
    signal?.removeEventListener('abort', abort);
    if (!finished) fail(false, 'Custom API request ended early.');
  });
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  return stream;
}
