import { Worker } from 'node:worker_threads';
import type { Api, AssistantMessage, AssistantMessageEvent, Context, Model, SimpleStreamOptions, TextContent, ThinkingContent, ToolCall } from '@mariozechner/pi-ai';
import type { WriterApiFormat } from '../../shared.ts';

export type CustomStreamSdk = Pick<typeof import('@mariozechner/pi-ai'), 'createAssistantMessageEventStream' | 'parseStreamingJson'> &
  Pick<typeof import('@mariozechner/pi-coding-agent'), 'estimateTokens'>;

// Keep host networking (including lowercase proxy variables and Windows paths)
// without exposing other providers' credentials or Node preload options.
const WORKER_ENV_KEYS = new Set([
  'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy', 'node_use_env_proxy',
  'node_extra_ca_certs', 'node_use_system_ca', 'ssl_cert_file', 'ssl_cert_dir',
  'systemroot', 'windir', 'comspec', 'tz', 'lang', 'lc_all',
]);

function parseNodeOptions(raw = ''): string[] {
  const tokens: string[] = [];
  let current = '', inQuotes = false, hasToken = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inQuotes) {
      if (ch === '\\' && i + 1 < raw.length) { current += raw[++i]; hasToken = true; }
      else if (ch === '"') inQuotes = false;
      else { current += ch; hasToken = true; }
    } else if (/\s/.test(ch)) {
      if (hasToken) { tokens.push(current); current = ''; hasToken = false; }
    } else if (ch === '"') {
      inQuotes = true; hasToken = true;
    } else {
      current += ch; hasToken = true;
    }
  }
  if (hasToken) tokens.push(current);
  return tokens;
}

/** Forward only proxy, TLS CA and basic OS settings so host LLM credentials
 *  never leak into custom provider SDKs. Preserves `--use-env-proxy` when set
 *  on the parent process via CLI flags or `NODE_OPTIONS`. */
export function customStreamEnv(source: NodeJS.ProcessEnv = process.env, execArgv: readonly string[] = process.execArgv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && WORKER_ENV_KEYS.has(key.toLowerCase())) env[key] = value;
  }
  const flagTokens = [...parseNodeOptions(source.NODE_OPTIONS), ...execArgv];
  let envProxyFlag: boolean | undefined;
  for (const token of flagTokens) {
    if (!token.startsWith('--')) continue;
    // Node selects a boolean flag by its name, including when it has an '=value' suffix.
    const normalized = token.split('=', 1)[0].replaceAll('_', '-');
    if (normalized === '--use-env-proxy') envProxyFlag = true;
    else if (normalized === '--no-use-env-proxy') envProxyFlag = false;
  }
  if (envProxyFlag === true) env.NODE_USE_ENV_PROXY = '1';
  else if (envProxyFlag === false) {
    for (const key of Object.keys(env)) if (key.toLowerCase() === 'node_use_env_proxy') delete env[key];
  }
  return env;
}

// Pi's provider SDKs use global fetch and some also consult the host's credentials.
// Isolate both per request so concurrent built-in providers retain their own settings.
export function customStream(ai: CustomStreamSdk, api: WriterApiFormat, model: Model<Api>, context: Context, options: SimpleStreamOptions = {}, probe = false) {
  const stream = ai.createAssistantMessageEventStream();
  const { signal, onPayload, onResponse } = options;
  // AgentCore also supplies executable tools and callbacks. Only serialize the wire inputs.
  const { temperature, apiKey, cacheRetention, sessionId, headers, timeoutMs,
    maxRetries, maxRetryDelayMs, metadata, reasoning, thinkingBudgets } = options;
  const tools = context.tools?.map(({ name, description, parameters }) => ({ name, description, parameters }));
  const overhead = Math.ceil(((context.systemPrompt?.length ?? 0) + JSON.stringify(tools ?? []).length) / 4);
  const input = context.messages.reduce((sum, message) => sum + ai.estimateTokens(message), overhead);
  // Summaries and regular replies share the saved ceiling and the available context.
  const maxTokens = Math.min(options.maxTokens ?? model.maxTokens, model.maxTokens, Math.max(1, model.contextWindow - input));
  const worker = new Worker(new URL('./custom-stream-worker.mjs', import.meta.url), {
    execArgv: [], env: customStreamEnv(), workerData: {
      model: { ...model, api, maxTokens }, probe, context: {
        systemPrompt: context.systemPrompt, messages: context.messages,
        tools,
      },
      settings: { temperature, maxTokens, apiKey, cacheRetention, sessionId, headers, timeoutMs,
        maxRetries, maxRetryDelayMs, metadata, reasoning, ...(thinkingBudgets && { thinkingBudgets }), transport: 'sse' },
      onPayload: Boolean(onPayload), onResponse: Boolean(onResponse),
    },
  });
  let finished = false;
  let partial: AssistantMessage | undefined;
  const toolJson = new Map<number, string>();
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
  const reconstruct = (msg: any): AssistantMessageEvent => {
    if (msg.type === 'start') {
      const started: AssistantMessage = { ...msg.partial, content: [] };
      partial = started;
      toolJson.clear();
      return { type: 'start', partial: started };
    }
    if (msg.type === 'done' || msg.type === 'error' || !partial) return msg;
    if (msg.meta) Object.assign(partial, msg.meta);
    if (msg.type === 'text_start') {
      partial.content[msg.contentIndex] = msg.block ? { ...msg.block } : { type: 'text', text: '' };
      return { type: 'text_start', contentIndex: msg.contentIndex, partial };
    }
    if (msg.type === 'thinking_start') {
      partial.content[msg.contentIndex] = msg.block ? { ...msg.block } : { type: 'thinking', thinking: '' };
      return { type: 'thinking_start', contentIndex: msg.contentIndex, partial };
    }
    if (msg.type === 'toolcall_start') {
      toolJson.set(msg.contentIndex, typeof msg.initialJson === 'string' ? msg.initialJson : '');
      partial.content[msg.contentIndex] = { ...msg.block, arguments: { ...(msg.block?.arguments ?? {}) } };
      return { type: 'toolcall_start', contentIndex: msg.contentIndex, partial };
    }
    if (msg.type === 'text_delta') {
      const block = partial.content[msg.contentIndex] as TextContent | undefined;
      if (block?.type === 'text') {
        block.text += msg.delta;
        if (msg.textSignature !== undefined) block.textSignature = msg.textSignature;
      }
      return { type: 'text_delta', contentIndex: msg.contentIndex, delta: msg.delta, partial };
    }
    if (msg.type === 'thinking_delta') {
      const block = partial.content[msg.contentIndex] as ThinkingContent | undefined;
      if (block?.type === 'thinking') {
        block.thinking += msg.delta;
        if (msg.thinkingSignature !== undefined) block.thinkingSignature = msg.thinkingSignature;
        if (msg.redacted !== undefined) block.redacted = msg.redacted;
      }
      return { type: 'thinking_delta', contentIndex: msg.contentIndex, delta: msg.delta, partial };
    }
    if (msg.type === 'toolcall_delta') {
      const next = (toolJson.get(msg.contentIndex) ?? '') + msg.delta;
      toolJson.set(msg.contentIndex, next);
      const block = partial.content[msg.contentIndex] as ToolCall | undefined;
      if (block?.type === 'toolCall') {
        if (msg.id && !block.id) block.id = msg.id;
        if (msg.name && !block.name) block.name = msg.name;
        if (msg.thoughtSignature !== undefined) block.thoughtSignature = msg.thoughtSignature;
        block.arguments = ai.parseStreamingJson(next);
      }
      return { type: 'toolcall_delta', contentIndex: msg.contentIndex, delta: msg.delta, partial };
    }
    if (msg.type === 'text_end' || msg.type === 'thinking_end') {
      partial.content[msg.contentIndex] = msg.block;
      return { type: msg.type, contentIndex: msg.contentIndex, content: msg.content, partial };
    }
    if (msg.type === 'toolcall_end') {
      toolJson.delete(msg.contentIndex);
      partial.content[msg.contentIndex] = msg.toolCall;
      return { type: 'toolcall_end', contentIndex: msg.contentIndex, toolCall: msg.toolCall, partial };
    }
    return msg;
  };
  worker.on('message', async msg => {
    if (finished) return;
    try {
      if (msg.hook) {
        const value = msg.hook === 'payload' ? await onPayload?.(msg.value, model) : await onResponse?.(msg.value, model);
        if (!finished) worker.postMessage(value);
      } else {
        finished = msg.type === 'done' || msg.type === 'error';
        stream.push(reconstruct(msg));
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
