// HTTP calls to Relay (share creation) and the Share Worker author API.
// Secrets travel only in headers: the author key as a bearer token, never in
// a URL, and no message built here includes a link or a key.
import type {
  ShareAuthorPatch, ShareAuthorView, ShareChangesResponse, ShareCreateRequest, ShareCreateResponse, ShareErrorCode,
  ShareRotateLinkResponse, ShareSnapshotReserveRequest, ShareSnapshotReserveResponse, ShareSnapshotUploadResponse,
} from '../../share-contract.ts';

export class ShareApiError extends Error {
  constructor(message: string, readonly statusCode: number, readonly code?: ShareErrorCode | string) { super(message); }
}

/** The fixed development bearer the dev share server accepts instead of Connect credentials. */
export const SHARE_DEV_BEARER = 'papilot-share-dev';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** A loopback http:// origin, or null for anything else. */
export function loopbackOrigin(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' || !LOOPBACK.has(url.hostname) || url.username || url.password || (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) return null;
    return url.origin;
  } catch { return null; }
}

/** The Share Worker origin from Relay's answer: https, or loopback http in development. */
export function shareOrigin(value: unknown, development: boolean): string {
  try {
    const url = new URL(String(value));
    if (url.protocol === 'https:' && !url.username && !url.password) return url.origin;
    if (development && loopbackOrigin(url.origin)) return url.origin;
  } catch { /* Refused below. */ }
  throw new ShareApiError('The share service answered with an unexpected address.', 502);
}

const MESSAGES: Partial<Record<string, string>> = {
  not_found: 'This share no longer exists.',
  revoked: 'Sharing has stopped for this link.',
  expired: 'This share link has expired.',
  closed: 'This share is not accepting comments.',
  too_large: 'This PDF is too large to share (the limit is 95 MB).',
  not_pdf: 'The file to share is not a PDF.',
  hash_mismatch: 'The PDF changed while it was uploading. Try again.',
  quota_exceeded: 'You have reached the limit for shares or versions. Stop sharing an older link and try again.',
  rate_limited: 'The share service is busy. Try again in a minute.',
  upload_conflict: 'This version was already published with different content. Try again.',
  account_pending_deletion: 'You cannot create a share while your Papilot Connect account is pending deletion.',
  auth_invalid: 'Sign in to Papilot Connect again to share.',
};

// Share Worker errors are { error, code }; Relay's are { error: { code, message } }
// or { error, code, reason }. Both become one message for the workspace.
async function failure(response: Response): Promise<ShareApiError> {
  let body: unknown = null;
  try { body = await response.json(); } catch { /* Not JSON. */ }
  const value = body as { error?: unknown; code?: unknown; message?: unknown } | null;
  const nested = value && typeof value.error === 'object' && value.error ? value.error as { code?: unknown; message?: unknown } : null;
  const code = String(value?.code ?? nested?.code ?? '') || undefined;
  const status = response.status === 401 || (response.status === 403 && code !== 'closed') ? 401 : response.status;
  const text = (code && MESSAGES[code])
    || (response.status === 401 ? MESSAGES.auth_invalid : '')
    || (typeof value?.error === 'string' ? value.error : typeof nested?.message === 'string' ? nested.message : '')
    || `The share service failed (${response.status}).`;
  return new ShareApiError(text.slice(0, 300), status >= 400 && status < 600 ? status : 502, code);
}

export class ShareClient {
  constructor(private fetcher: typeof fetch = fetch) {}

  private async call<T>(url: string, init: RequestInit & { timeout?: number }): Promise<T> {
    let response: Response;
    try {
      response = await this.fetcher(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(init.timeout ?? 30_000) });
    } catch (error) {
      throw new ShareApiError((error as Error)?.name === 'TimeoutError' ? 'The share service did not answer in time.' : 'Could not reach the share service. Check your connection.', 503, 'network');
    }
    if (!response.ok) throw await failure(response);
    if (response.status === 204) return undefined as T;
    return await response.json() as T;
  }

  private json(method: string, bearer: string, body?: unknown): RequestInit {
    return { method, headers: { authorization: `Bearer ${bearer}`, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json; charset=utf-8' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
  }

  private author(origin: string, shareId: string, rest = '') {
    return `${origin}/api/author/shares/${encodeURIComponent(shareId)}${rest}`;
  }

  create(relayUrl: string, bearer: string, body: ShareCreateRequest) {
    return this.call<ShareCreateResponse>(`${relayUrl.replace(/\/+$/, '')}/v1/client/shares`, this.json('POST', bearer, body));
  }
  view(origin: string, shareId: string, key: string) {
    return this.call<ShareAuthorView>(this.author(origin, shareId), this.json('GET', key));
  }
  patch(origin: string, shareId: string, key: string, body: ShareAuthorPatch) {
    return this.call<ShareAuthorView>(this.author(origin, shareId), this.json('PATCH', key, body));
  }
  reserve(origin: string, shareId: string, key: string, body: ShareSnapshotReserveRequest) {
    return this.call<ShareSnapshotReserveResponse>(this.author(origin, shareId, '/snapshots'), this.json('POST', key, body));
  }
  upload(origin: string, shareId: string, key: string, snapshotId: string, pdf: Uint8Array) {
    return this.call<ShareSnapshotUploadResponse>(this.author(origin, shareId, `/snapshots/${encodeURIComponent(snapshotId)}/pdf`), {
      method: 'PUT', timeout: 15 * 60_000,
      headers: { authorization: `Bearer ${key}`, accept: 'application/json', 'content-type': 'application/pdf', 'content-length': String(pdf.byteLength) },
      body: pdf as unknown as BodyInit,
    });
  }
  changes(origin: string, shareId: string, key: string, after: number, limit: number) {
    return this.call<ShareChangesResponse>(this.author(origin, shareId, `/changes?after=${after}&limit=${limit}`), this.json('GET', key));
  }
  rotate(origin: string, shareId: string, key: string) {
    return this.call<ShareRotateLinkResponse>(this.author(origin, shareId, '/rotate-link'), this.json('POST', key));
  }
  revoke(origin: string, shareId: string, key: string) {
    return this.call<void>(this.author(origin, shareId, '/revoke'), this.json('POST', key));
  }
}
