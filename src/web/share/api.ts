import {
  SHARE_HEADER_ACCOUNT,
  SHARE_HEADER_LINK,
  SHARE_HEADER_PARTICIPANT,
  SHARE_LIMITS,
  type ShareAccountView,
  type ShareError,
  type ShareErrorCode,
  type ShareGuestComment,
  type ShareGuestCommentPut,
  type ShareGuestCommentsResponse,
  type ShareGuestView,
  type ShareParticipantClaimResponse,
  type ShareParticipantCreateRequest,
  type ShareParticipantCreateResponse,
  type ShareParticipantRef,
  type ShareSendResponse,
  type ShareSessionCreateRequest,
  type ShareSessionCreateResponse,
} from '../../share-contract.ts';
import { nextClientId } from './comment-model.ts';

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

const STATUS_CODES: Record<number, ShareErrorCode> = { 401: 'signed_out', 404: 'not_found', 413: 'too_large', 429: 'rate_limited' };

/** Who a request acts as: a guest by the participant token their browser holds, or an account by its session. */
export interface ShareAuth { participantToken?: string; sessionToken?: string }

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
  /** Absent only for the account routes, which open no share. */
  linkToken?: string;
  auth?: ShareAuth;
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

// The link token, the participant token and the account session travel in headers only: never in a path, a query or a cookie.
async function request(url: string, options: RequestOptions): Promise<Response> {
  const headers: Record<string, string> = {};
  if (options.linkToken) headers[SHARE_HEADER_LINK] = options.linkToken;
  if (options.auth?.participantToken) headers[SHARE_HEADER_PARTICIPANT] = options.auth.participantToken;
  if (options.auth?.sessionToken) headers[SHARE_HEADER_ACCOUNT] = options.auth.sessionToken;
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

/** The PDF of one version of the paper. A version the share does not have answers `not_found`. */
export async function fetchPdf(linkToken: string, version: number, signal?: AbortSignal): Promise<Uint8Array> {
  return new Uint8Array(await (await request(`/api/s/pdf?version=${version}`, { linkToken, signal, timeout: false })).arrayBuffer());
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

/** Joins the share. With a session the reviewer is the account's, and the answer has no participant token; without one, a guest of this browser. */
export function createParticipant(linkToken: string, displayName: string, sessionToken?: string): Promise<ShareParticipantCreateResponse> {
  const body: ShareParticipantCreateRequest = { displayName };
  return requestJson<ShareParticipantCreateResponse>('/api/s/participants', { method: 'POST', linkToken, ...(sessionToken ? { auth: { sessionToken } } : {}), body });
}

/** Who the account is on this share, once it has taken over the guest this browser was (`participantToken`). */
export function claimParticipant(linkToken: string, sessionToken: string, participantToken?: string): Promise<ShareParticipantClaimResponse> {
  return requestJson<ShareParticipantClaimResponse>('/api/s/participants/claim', { method: 'POST', linkToken, auth: { sessionToken, participantToken } });
}

export function renameParticipant(linkToken: string, auth: ShareAuth, displayName: string): Promise<ShareParticipantRef> {
  return requestJson<ShareParticipantRef>('/api/s/participants/me', { method: 'PATCH', linkToken, auth, body: { displayName } });
}

/** Whether the service offers sign-in, and whose the session is while it lasts. */
export function fetchAccount(sessionToken?: string): Promise<ShareAccountView> {
  return requestJson<ShareAccountView>('/api/account', sessionToken ? { auth: { sessionToken } } : {});
}

/** Turns the provider's answer into a session. The verifier proves this browser is the one that asked. */
export function createSession(code: string, verifier: string): Promise<ShareSessionCreateResponse> {
  const body: ShareSessionCreateRequest = { code, verifier };
  return requestJson<ShareSessionCreateResponse>('/api/account/session', { method: 'POST', body });
}

export async function deleteSession(sessionToken: string): Promise<void> {
  await request('/api/account/session', { method: 'DELETE', auth: { sessionToken } });
}

/**
 * The reviewer's comments, oldest first, with the name the service has for them now and the number of deletions the
 * author has not received. `participant` is null for an account that has not commented here.
 */
export async function listComments(linkToken: string, auth: ShareAuth): Promise<Omit<ShareGuestCommentsResponse, 'next'>> {
  const comments: ShareGuestComment[] = [];
  const seen = new Set<string>();
  let after: string | null = null;
  for (;;) {
    const query: string = `?limit=${SHARE_LIMITS.pageSize}${after ? `&after=${encodeURIComponent(after)}` : ''}`;
    const page: ShareGuestCommentsResponse = await requestJson<ShareGuestCommentsResponse>(`/api/s/comments${query}`, { linkToken, auth });
    comments.push(...page.comments);
    // A cursor that repeats would never end.
    if (!page.next || seen.has(page.next)) return { participant: page.participant, comments, unsentDeletions: page.unsentDeletions };
    seen.add(page.next);
    after = page.next;
  }
}

/**
 * Creates the comment under `clientId`, or replaces the text of the one that exists there. A deleted comment the
 * author still has undeleted comes back with that text; any other deleted comment answers `deleted`.
 */
export function putComment(linkToken: string, auth: ShareAuth, clientId: string, mark: ShareGuestCommentPut): Promise<ShareGuestComment> {
  return requestJson<ShareGuestComment>(`/api/s/comments/${encodeURIComponent(clientId)}`, { method: 'PUT', linkToken, auth, body: mark });
}

/**
 * Saves a comment, and follows a deletion it meets: when the service keeps the comment deleted, the text is written
 * under the clientId that follows from it (`nextClientId`), until one takes it. The answer says which, in `clientId`.
 * `follow` hears of each such clientId before it is used, and stops the save by returning false.
 */
export async function putCommentFollowing(
  linkToken: string,
  auth: ShareAuth,
  clientId: string,
  mark: ShareGuestCommentPut,
  by: 'edit' | 'undo',
  follow: (next: string) => boolean = () => true,
): Promise<ShareGuestComment> {
  for (let savedAs = clientId; ;) {
    try {
      return await putComment(linkToken, auth, savedAs, mark);
    } catch (error) {
      if (!(error instanceof ShareApiError && error.code === 'deleted')) throw error;
      savedAs = await nextClientId(savedAs, by);
      if (!follow(savedAs)) throw error;
    }
  }
}

export async function deleteComment(linkToken: string, auth: ShareAuth, clientId: string): Promise<void> {
  await request(`/api/s/comments/${encodeURIComponent(clientId)}`, { method: 'DELETE', linkToken, auth });
}

/**
 * Delivers to the author everything the reviewer has that the author has not: new comments, changed text, deletions.
 * With nothing to deliver the answer says so, so sending again after a lost answer is safe.
 */
export function sendComments(linkToken: string, auth: ShareAuth): Promise<ShareSendResponse> {
  return requestJson<ShareSendResponse>('/api/s/send', { method: 'POST', linkToken, auth });
}
