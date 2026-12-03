import type { WriterApiFormat } from '../../shared.ts';

type Endpoint = { api: WriterApiFormat; baseUrl: string; key: string };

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

export async function fetchCustomModels(endpoint: Endpoint): Promise<string[]> {
  const google = endpoint.api === 'google-generative-ai', anthropic = endpoint.api === 'anthropic-messages';
  const path = anthropic ? '/v1/models' : '/models';
  const models = new Set<string>(), cursors = new Set<string>();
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
      if (typeof id === 'string' && validModelId(id, endpoint.api)) models.add(id);
    }
    cursor = googleList ? result.nextPageToken : anthropic && result.has_more ? result.last_id : '';
    if (cursor && (typeof cursor !== 'string' || cursors.has(cursor))) throw new Error('The endpoint did not return a valid API response.');
    cursors.add(cursor);
  } while (cursor);
  return [...models].sort();
}
