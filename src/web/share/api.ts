import {
  SHARE_HEADER_LINK,
  SHARE_HEADER_PARTICIPANT,
  SHARE_LIMITS,
  type ShareError,
  type ShareErrorCode,
  type ShareGuestComment,
  type ShareGuestCommentPut,
  type ShareGuestCommentsResponse,
  type ShareGuestView,
  type ShareParticipantCreateRequest,
  type ShareParticipantCreateResponse,
  type ShareParticipantRef,
} from '../../share-contract.ts';

/** `network`: no answer arrived, so the request may or may not have reached the service. */
export type ShareApiErrorCode = ShareErrorCode | 'network' | 'unknown';

/** `message` is a diagnostic in English; the viewer shows localized text chosen by `code`. */
export class ShareApiError extends Error {
  readonly status: number;
  readonly code: ShareApiErrorCode;

  constructor(status: number, code: ShareApiErrorCode, message: string) {
    super(message);
    this.name = 'ShareApiError';
    this.status = status;
    this.code = code;
  }
}

const STATUS_CODES: Record<number, ShareErrorCode> = { 404: 'not_found', 413: 'too_large', 429: 'rate_limited' };

/** Reads the service's error envelope; an answer without one (a proxy's, say) is named by its status. */
export async function errorFromResponse(response: Response): Promise<ShareApiError> {
  let body: Partial<ShareError> | null = null;
  try {
    if ((response.headers.get('content-type') ?? '').includes('application/json')) body = await response.json() as Partial<ShareError> | null;
  } catch {
    body = null;
  }
  const code = typeof body?.code === 'string' && body.code ? body.code : STATUS_CODES[response.status] ?? 'unknown';
  const message = typeof body?.error === 'string' && body.error.trim() ? body.error.trim() : `Request failed (${response.status})`;
  return new ShareApiError(response.status, code, message);
}

interface RequestOptions {
  method?: string;
  linkToken: string;
  participantToken?: string;
  body?: unknown;
  signal?: AbortSignal;
  /** False for the PDF, whose download takes as long as its size and the connection need. */
  timeout?: boolean;
}

// A request that gets no answer in this time counts as failed, so the editor waiting on it can be used again.
// Saving again repeats the same request, which the service answers alike whether or not the first one landed.
const REQUEST_TIMEOUT_MS = 30_000;

/** A signal that aborts when the caller's does or when the time is up. AbortSignal.any does this, but Safari has it only from 17.4. */
function requestSignal(options: RequestOptions): AbortSignal | undefined {
  if (options.timeout === false) return options.signal;
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const caller = options.signal;
  if (!caller) return timeout;
  const either = new AbortController();
  for (const signal of [caller, timeout]) {
    if (signal.aborted) either.abort(signal.reason);
    else signal.addEventListener('abort', () => either.abort(signal.reason), { once: true });
  }
  return either.signal;
}

// The link and participant tokens travel in headers only: never in a path, a query or a cookie.
async function request(url: string, options: RequestOptions): Promise<Response> {
  const headers: Record<string, string> = { [SHARE_HEADER_LINK]: options.linkToken };
  if (options.participantToken) headers[SHARE_HEADER_PARTICIPANT] = options.participantToken;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json; charset=utf-8';
  let response: Response;
  try {
    response = await fetch(url, {
      method: options.method ?? 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      credentials: 'omit',
      cache: 'no-store',
      signal: requestSignal(options),
    });
  } catch (error) {
    // The caller's own abort. A timeout is a TimeoutError, reported like any request that got no answer.
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ShareApiError(0, 'network', error instanceof Error ? error.message : 'Network error');
  }
  if (!response.ok) throw await errorFromResponse(response);
  return response;
}

async function requestJson<T>(url: string, options: RequestOptions): Promise<T> {
  const response = await request(url, options);
  try {
    return await response.json() as T;
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    // The answer broke off or timed out part way: as good as none.
    throw new ShareApiError(0, 'network', error instanceof Error ? error.message : 'Network error');
  }
}

export function fetchShare(linkToken: string, signal?: AbortSignal): Promise<ShareGuestView> {
  return requestJson<ShareGuestView>('/api/s/share', { linkToken, signal });
}

export async function fetchPdf(linkToken: string, signal?: AbortSignal): Promise<Uint8Array> {
  return new Uint8Array(await (await request('/api/s/pdf', { linkToken, signal, timeout: false })).arrayBuffer());
}

/** What the link alone opens now. Any other failure (offline, a server error) is thrown: it says nothing about the link. */
export async function linkState(linkToken: string): Promise<'live' | 'invalid' | 'revoked' | 'expired'> {
  try {
    await fetchShare(linkToken);
    return 'live';
  } catch (error) {
    if (error instanceof ShareApiError) {
      if (error.code === 'not_found') return 'invalid';
      if (error.code === 'revoked' || error.code === 'expired') return error.code;
    }
    throw error;
  }
}

export function createParticipant(linkToken: string, displayName: string): Promise<ShareParticipantCreateResponse> {
  const body: ShareParticipantCreateRequest = { displayName };
  return requestJson<ShareParticipantCreateResponse>('/api/s/participants', { method: 'POST', linkToken, body });
}

export function renameParticipant(linkToken: string, participantToken: string, displayName: string): Promise<ShareParticipantRef> {
  return requestJson<ShareParticipantRef>('/api/s/participants/me', { method: 'PATCH', linkToken, participantToken, body: { displayName } });
}

/** The reviewer's comments, oldest first, with the name the service has for them now. */
export async function listComments(linkToken: string, participantToken: string): Promise<Pick<ShareGuestCommentsResponse, 'participant' | 'comments'>> {
  const comments: ShareGuestComment[] = [];
  const seen = new Set<string>();
  let after: string | null = null;
  for (;;) {
    const query: string = `?limit=${SHARE_LIMITS.pageSize}${after ? `&after=${encodeURIComponent(after)}` : ''}`;
    const page: ShareGuestCommentsResponse = await requestJson<ShareGuestCommentsResponse>(`/api/s/comments${query}`, { linkToken, participantToken });
    comments.push(...page.comments);
    // A cursor that repeats would never end.
    if (!page.next || seen.has(page.next)) return { participant: page.participant, comments };
    seen.add(page.next);
    after = page.next;
  }
}

/** Creates the comment under `clientId`, or replaces the text of the one that exists there. */
export function putComment(linkToken: string, participantToken: string, clientId: string, mark: ShareGuestCommentPut): Promise<ShareGuestComment> {
  return requestJson<ShareGuestComment>(`/api/s/comments/${encodeURIComponent(clientId)}`, { method: 'PUT', linkToken, participantToken, body: mark });
}

export async function deleteComment(linkToken: string, participantToken: string, clientId: string): Promise<void> {
  await request(`/api/s/comments/${encodeURIComponent(clientId)}`, { method: 'DELETE', linkToken, participantToken });
}
