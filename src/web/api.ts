import { errorText, t } from './i18n.ts';

let activeEnvironmentId = '';

export function getActiveEnvironmentId(): string {
  return activeEnvironmentId;
}

export function setActiveEnvironmentId(environmentId: string): void {
  activeEnvironmentId = environmentId;
}

// Long operations wait for the server. The caller may cancel a request when
// its view closes or a newer selection replaces it.
export async function requestApi<T = any>(route: string, token: string, body?: unknown, signal?: AbortSignal, priority?: RequestPriority): Promise<T> {
  const file = body instanceof File, form = body instanceof FormData;
  const response = await fetch('/api' + route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(!form ? { 'Content-Type': file ? 'application/octet-stream' : 'application/json' } : {}),
      'X-Papilot-Token': token,
      ...(body !== undefined && activeEnvironmentId ? { 'X-Papilot-Env': activeEnvironmentId } : {}),
      ...(file ? { 'X-Papilot-Filename': encodeURIComponent(body.name) } : {}),
    },
    ...(body === undefined ? {} : { body: file || form ? body : JSON.stringify(body) }),
    signal,
    ...(priority ? { priority } : {}),
  });
  const value = await response.json().catch(() => ({}));
  // An Overleaf request that needs a sign-in names the server to sign in to.
  if (!response.ok) {
    if (response.status === 409 && value.environmentMismatch && typeof window !== 'undefined') {
      window.dispatchEvent(new Event('papilot:environment-mismatch'));
    }
    throw Object.assign(
      new Error(value.error ? errorText(value.error, value.errorValues) : t('Request failed. Please try again.')),
      { status: response.status },
      typeof value.signIn === 'string' ? { signIn: value.signIn } : {},
      value.environmentMismatch ? { environmentMismatch: true } : {},
    );
  }
  return value;
}

// The state the app polls. Sending the tag of the state it shows lets the
// server answer an unchanged one with an empty 304, returned here as null.
export async function requestState<T>(token: string, tag: string, signal?: AbortSignal): Promise<{ value: T | null; tag: string }> {
  const response = await fetch('/api/state', { headers: { 'X-Papilot-Token': token, ...(tag ? { 'If-None-Match': tag } : {}) }, cache: 'no-store', signal });
  if (response.status === 304) return { value: null, tag };
  const value = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (value.activeRemote && typeof value.activeRemote.environmentId === 'string') {
      activeEnvironmentId = value.activeRemote.environmentId;
    }
    throw Object.assign(
      new Error(value.error ? errorText(value.error) : t('Request failed. Please try again.')),
      {
        status: response.status,
        ...(value.connectAuthRequired ? { connectAuthRequired: true } : {}),
        ...(value.remoteEnvironmentOffline ? { remoteEnvironmentOffline: true } : {}),
        ...(typeof value.csrf === 'string' && value.csrf ? { csrf: value.csrf } : {}),
        ...(value.activeRemote && typeof value.activeRemote === 'object' ? { activeRemote: value.activeRemote } : {}),
      },
    );
  }
  const connect = (value as { connect?: { environmentId?: string; activeRemote?: { environmentId?: string } | null } })?.connect;
  if (connect) {
    activeEnvironmentId = connect.activeRemote?.environmentId || connect.environmentId || '';
  }
  return { value, tag: response.headers.get('ETag') || '' };
}
