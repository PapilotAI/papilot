import { Worker } from 'node:worker_threads';
import type { Api, AssistantMessage, Context, Model, SimpleStreamOptions } from '@mariozechner/pi-ai';
import type { WriterApiFormat } from '../../shared.ts';

export type CustomStreamSdk = Pick<typeof import('@mariozechner/pi-ai'), 'createAssistantMessageEventStream'> &
  Pick<typeof import('@mariozechner/pi-coding-agent'), 'estimateTokens'>;

// Keep host networking (including lowercase proxy variables and Windows paths)
// without exposing other providers' credentials or Node preload options.
const networkEnv = new Set(['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'NODE_USE_ENV_PROXY',
  'NODE_EXTRA_CA_CERTS', 'NODE_USE_SYSTEM_CA', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'SYSTEMROOT', 'WINDIR']);

// Pi's provider SDKs use global fetch and some also consult the host's credentials.
// Isolate both per request so concurrent built-in providers retain their own settings.
export function customStream(ai: CustomStreamSdk, api: WriterApiFormat, model: Model<Api>, context: Context, options: SimpleStreamOptions = {}, probe = false) {
  const stream = ai.createAssistantMessageEventStream();
  const { signal, onPayload, onResponse } = options;
  // AgentCore also supplies executable tools and callbacks. Only serialize the wire inputs.
  const { temperature, apiKey, cacheRetention, sessionId, headers, timeoutMs,
    maxRetries, maxRetryDelayMs, metadata, reasoning } = options;
  const tools = context.tools?.map(({ name, description, parameters }) => ({ name, description, parameters }));
  const overhead = Math.ceil(((context.systemPrompt?.length ?? 0) + JSON.stringify(tools ?? []).length) / 4);
  const input = context.messages.reduce((sum, message) => sum + ai.estimateTokens(message), overhead);
  // Summaries and regular replies share the saved ceiling and the available context.
  const maxTokens = Math.min(options.maxTokens ?? model.maxTokens, model.maxTokens, Math.max(1, model.contextWindow - input));
  const thinkingBudgets = { ...options.thinkingBudgets };
  if (api === 'google-generative-ai' && reasoning && reasoning !== 'xhigh') {
    // Named level-based Gemini models ignore numeric budgets. Budget-based models and
    // relay aliases need a concrete amount below the combined thought/output allowance.
    const budget = thinkingBudgets[reasoning] ?? { minimal: 128, low: 2048, medium: 8192, high: 24576 }[reasoning];
    thinkingBudgets[reasoning] = Math.min(budget, Math.max(0, maxTokens - 1));
  }
  const worker = new Worker(new URL('./custom-stream-worker.mjs', import.meta.url), {
    execArgv: [],
    env: Object.fromEntries(Object.entries(process.env).filter(([name]) => networkEnv.has(name.toUpperCase()))),
    workerData: {
      model: { ...model, api, maxTokens }, probe, context: {
        systemPrompt: context.systemPrompt, messages: context.messages,
        tools,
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
