// HTTP calls to Relay (share creation) and the Share Worker author API.
// Secrets travel only in headers: the author key as a bearer token, never in
// a URL, and no message built here includes a link or a key.
import {
  SHARE_HEADER_PDF_PAGES, SHARE_HEADER_PDF_SHA256,
  type ShareAuthorView, type ShareChangesResponse, type ShareCreateRequest, type ShareCreateResponse, type ShareErrorCode, type SharePlacement,
  type SharePlacementsPut, type ShareVersion,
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

// What the workspace shows for each code. Written as `error` entries, which the translation catalog collects.
const MESSAGES: Partial<Record<string, { error: string }>> = {
  not_found: { error: 'This share no longer exists.' },
  revoked: { error: 'Sharing has stopped for this link.' },
  expired: { error: 'This share link has expired.' },
  too_large: { error: 'This PDF is too large to share (the limit is 95 MB).' },
  not_pdf: { error: 'The file to share is not a PDF.' },
  hash_mismatch: { error: 'The PDF changed while it was uploading. Try again.' },
  quota_exceeded: { error: 'Your shared PDFs have reached the storage limit (1 GB). Stop sharing links you no longer need: their PDFs are deleted 30 days after a link ends.' },
  rate_limited: { error: 'The share service is busy. Try again in a minute.' },
  upload_conflict: { error: 'This link already has another PDF as that version. Create a new link.' },
  account_pending_deletion: { error: 'You cannot create a share while your Papilot Connect account is pending deletion.' },
  auth_invalid: { error: 'Sign in to Papilot Connect again to share.' },
};
// For an answer that says nothing more than its status.
const FAILED = { error: 'The share service failed. Try again later.' };

// Share Worker errors are { error, code }; Relay's are { error: { code, message } }
// or { error, code, reason }. Both become one message for the workspace.
async function failure(response: Response): Promise<ShareApiError> {
  let body: unknown = null;
  try { body = await response.json(); } catch { /* Not JSON. */ }
  const value = body as { error?: unknown; code?: unknown; message?: unknown } | null;
  const nested = value && typeof value.error === 'object' && value.error ? value.error as { code?: unknown; message?: unknown } : null;
  const code = String(value?.code ?? nested?.code ?? '') || undefined;
  const status = response.status === 401 || response.status === 403 ? 401 : response.status;
  const text = (code && MESSAGES[code]?.error)
    || (response.status === 401 ? MESSAGES.auth_invalid?.error : '')
    || (typeof value?.error === 'string' ? value.error : typeof nested?.message === 'string' ? nested.message : '')
    || FAILED.error;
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
    try { return await response.json() as T; }
    catch { throw new ShareApiError('The share service answered with something unexpected.', 502); }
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
  /** Uploads a version of the share's PDF, the latest plus one; a version's own PDF sent again is answered as stored. */
  upload(origin: string, shareId: string, key: string, version: number, pdf: Uint8Array, sha256: string, pageCount: number) {
    return this.call<ShareVersion>(this.author(origin, shareId, `/versions/${version}/pdf`), {
      method: 'PUT', timeout: 15 * 60_000,
      headers: { authorization: `Bearer ${key}`, accept: 'application/json', 'content-type': 'application/pdf', 'content-length': String(pdf.byteLength),
        [SHARE_HEADER_PDF_SHA256]: sha256, [SHARE_HEADER_PDF_PAGES]: String(pageCount) },
      body: pdf as unknown as BodyInit,
    });
  }
  /** Stores where comments made on other versions sit in `version`: at most SHARE_LIMITS.placementsPerRequest at once. */
  placements(origin: string, shareId: string, key: string, version: number, placements: SharePlacement[]) {
    return this.call<void>(this.author(origin, shareId, `/versions/${version}/placements`), this.json('PUT', key, { placements } satisfies SharePlacementsPut));
  }
  changes(origin: string, shareId: string, key: string, after: number, limit: number) {
    return this.call<ShareChangesResponse>(this.author(origin, shareId, `/changes?after=${after}&limit=${limit}`), this.json('GET', key));
  }
  revoke(origin: string, shareId: string, key: string) {
    return this.call<void>(this.author(origin, shareId, '/revoke'), this.json('POST', key));
  }
}
