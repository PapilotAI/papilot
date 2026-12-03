import { CUSTOM_MODEL_DEFAULTS, writerEfforts, type WriterApiFormat, type WriterEffort, type WriterListedModel, type WriterModelSettings } from '../../shared.ts';

type Endpoint = { api: WriterApiFormat; baseUrl: string; key: string };

const tokenLimit = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export function customLimits(settings: WriterModelSettings) {
  const contextWindow = settings.contextWindow ?? CUSTOM_MODEL_DEFAULTS.contextWindow;
  return { contextWindow, maxTokens: settings.maxTokens ?? Math.min(contextWindow, CUSTOM_MODEL_DEFAULTS.maxTokens) };
}

export function customSettings(input: Record<string, unknown>, api: WriterApiFormat): WriterModelSettings {
  const { contextWindow, maxTokens, effort, efforts } = input;
  const levels = writerEfforts(api, Array.isArray(efforts));
  const isEffort = (value: unknown): value is WriterEffort => levels.some(level => level === value);
  if (contextWindow !== undefined && !tokenLimit(contextWindow) || maxTokens !== undefined && !tokenLimit(maxTokens))
    throw new Error('Token limits must be positive whole numbers.');
  const limits = { contextWindow, maxTokens };
  const effective = customLimits(limits);
  if (effective.maxTokens > effective.contextWindow)
    throw new Error('Maximum output cannot exceed the context window.');
  if (efforts !== undefined && (!Array.isArray(efforts) || !efforts.every(isEffort)) ||
      effort !== undefined && effort !== 'off' && (!isEffort(effort) || Array.isArray(efforts) && !efforts.includes(effort)))
    throw new Error('Choose a supported reasoning effort.');
  return { ...limits, effort, efforts: efforts && levels.filter(level => efforts.includes(level)) };
}

function listedSettings(row: Record<string, any>, api: WriterApiFormat): WriterModelSettings {
  const window = row.contextWindow ?? row.context_window ?? row.context_length ?? row.inputTokenLimit ?? row.max_input_tokens;
  const output = row.maxTokens ?? row.max_output_tokens ?? row.outputTokenLimit ?? row.top_provider?.max_completion_tokens ?? row.max_tokens;
  const raw = row.efforts ?? row.supported_reasoning_levels;
  const levels = writerEfforts(api, true), native = row.capabilities?.effort;
  let efforts: readonly WriterEffort[] | undefined;
  if (Array.isArray(raw)) efforts = levels.filter(level => raw.some(item => (item?.effort ?? item) === level));
  else if (native?.supported) efforts = levels.filter(level => native[level]?.supported);
  else if (row.thinking === true || row.reasoning === true || row.capabilities?.thinking?.supported || Array.isArray(row.supported_parameters) && row.supported_parameters.includes('reasoning'))
    efforts = levels.filter(level => level !== 'xhigh');
  else if (row.thinking === false || row.reasoning === false || row.capabilities?.thinking?.supported === false) efforts = [];
  const effort = row.default_reasoning_effort;
  return {
    ...(tokenLimit(window) && { contextWindow: window }),
    ...(tokenLimit(output) && (!tokenLimit(window) || output <= window) && { maxTokens: output }),
    ...(efforts && { efforts: [...efforts] }),
    ...(levels.includes(effort) && (!efforts || efforts.includes(effort)) && { effort }),
  };
}

export function validModelId(id: string, api: WriterApiFormat) {
  if (!id || id.length > 160 || /[\s\u0000-\u001f\u007f]/.test(id)) return false;
  // Gemini puts the model in the URL path. Other protocols carry it in the JSON body.
  return api !== 'google-generative-ai' || /^[\w.-]+(?:\/[\w.-]+)*$/.test(id) && !id.split('/').some(part => part === '.' || part === '..');
}

export function customRuntimeBase({ api, baseUrl }: Pick<Endpoint, 'api' | 'baseUrl'>) {
  // Anthropic's SDK appends /v1/messages. The Gemini SDK expects a versioned base.
  if (api === 'anthropic-messages') return baseUrl.replace(/\/v1$/, '');
  if (api === 'google-generative-ai' && new URL(baseUrl).pathname === '/') return baseUrl + '/v1beta';
  return baseUrl;
}

async function modelPage(endpoint: Endpoint, route: string, signal: AbortSignal) {
  const { api, key } = endpoint;
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (api === 'anthropic-messages') {
    headers['anthropic-version'] = '2023-06-01';
    headers['x-api-key'] = key;
  } else if (api === 'google-generative-ai') headers['x-goog-api-key'] = key;
  else headers.Authorization = 'Bearer ' + key;
  const url = customRuntimeBase(endpoint) + route;
  let response = await fetch(url, { headers, redirect: 'error', signal });
  // Some relays expose an OpenAI-style model list for every generation protocol.
  if (!headers.Authorization && (response.status === 401 || response.status === 403)) {
    await response.body?.cancel();
    response = await fetch(url, { headers: { Accept: 'application/json', Authorization: 'Bearer ' + key }, redirect: 'error', signal });
  }
  // Upstream error bodies can echo credentials. Only expose the status.
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`The API returned HTTP ${response.status}.`);
  }
  try { return await response.json(); }
  catch { throw new Error('The endpoint did not return a valid API response.'); }
}

export async function fetchCustomModels(endpoint: Endpoint): Promise<WriterListedModel[]> {
  const google = endpoint.api === 'google-generative-ai', anthropic = endpoint.api === 'anthropic-messages';
  const path = anthropic ? '/v1/models' : '/models';
  const models = new Map<string, WriterListedModel>(), cursors = new Set<string>();
  const signal = AbortSignal.timeout(20000);
  let cursor = '';
  do {
    const page = cursor ? '?' + new URLSearchParams({ [google ? 'pageToken' : 'after_id']: cursor }) : '';
    const result = await modelPage(endpoint, path + page, signal);
    const googleList = google && Array.isArray(result?.models);
    const rows = googleList ? result.models : result?.data;
    if (!Array.isArray(rows)) throw new Error('The endpoint did not return a model list.');
    for (const row of rows) {
      const id = googleList && typeof row?.name === 'string' ? row.name.replace(/^models\//, '') : row?.id;
      if (googleList && Array.isArray(row?.supportedGenerationMethods) && !row.supportedGenerationMethods.includes('generateContent')) continue;
      if (typeof id === 'string' && validModelId(id, endpoint.api) && !models.has(id)) models.set(id, { id, ...listedSettings(row, endpoint.api) });
    }
    cursor = googleList ? result.nextPageToken : anthropic && result.has_more ? result.last_id : '';
    if (cursor && (typeof cursor !== 'string' || cursors.has(cursor))) throw new Error('The endpoint did not return a valid API response.');
    cursors.add(cursor);
  } while (cursor);
  return [...models.keys()].sort().map(id => models.get(id)!);
}
