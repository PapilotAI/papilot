import {
  SHARE_HEADER_LINK,
  SHARE_HEADER_PARTICIPANT,
  SHARE_LIMITS,
  type ShareError,
  type ShareErrorCode,
  type ShareGuestComment,
  type ShareGuestCommentCreate,
  type ShareGuestCommentEdit,
  type ShareGuestCommentsResponse,
  type ShareGuestView,
  type ShareParticipantCreateRequest,
  type ShareParticipantCreateResponse,
} from '../../share-contract.ts';

export type ShareApiErrorCode = ShareErrorCode | 'network' | 'unknown';

/** `message` is a diagnostic in English; the viewer shows localized text chosen by `code`. */
export class ShareApiError extends Error {
  readonly status: number;
  readonly code: ShareApiErrorCode;
  readonly current?: ShareGuestComment;

  constructor(status: number, code: ShareApiErrorCode, message: string, current?: ShareGuestComment) {
    super(message);
    this.name = 'ShareApiError';
    this.status = status;
    this.code = code;
    this.current = current;
  }
}

export function isTerminalAccessError(code: ShareApiErrorCode): code is 'not_found' | 'revoked' | 'expired' {
  return code === 'not_found' || code === 'revoked' || code === 'expired';
}

export function isRetryableError(error: ShareApiError): boolean {
  if (error.code === 'network' || error.code === 'rate_limited') return true;
  if (error.status >= 500) return true;
  return false;
}

function buildHeaders(linkToken: string, participantToken?: string, json = false): HeadersInit {
  const headers: Record<string, string> = {
    [SHARE_HEADER_LINK]: linkToken,
  };
  if (participantToken) headers[SHARE_HEADER_PARTICIPANT] = participantToken;
  if (json) headers['Content-Type'] = 'application/json; charset=utf-8';
  return headers;
}

async function parseError(response: Response): Promise<ShareApiError> {
  let body: Partial<ShareError> | null = null;
  try {
    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      body = (await response.json()) as Partial<ShareError>;
    }
  } catch {
    body = null;
  }
  const code: ShareApiErrorCode = typeof body?.code === 'string'
    ? (body.code as ShareErrorCode)
    : response.status === 404
      ? 'not_found'
      : response.status === 403
        ? 'closed'
        : response.status === 429
          ? 'rate_limited'
          : response.status === 413
            ? 'too_large'
            : 'unknown';
  const message = typeof body?.error === 'string' && body.error.trim()
    ? body.error.trim()
    : `Request failed (${response.status})`;
  return new ShareApiError(response.status, code, message, body?.current);
}

async function requestJson<T>(
  url: string,
  options: {
    method?: string;
    linkToken: string;
    participantToken?: string;
    body?: unknown;
    signal?: AbortSignal;
  },
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: options.method ?? 'GET',
      headers: buildHeaders(options.linkToken, options.participantToken, options.body !== undefined),
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      credentials: 'omit',
      cache: 'no-store',
      signal: options.signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ShareApiError(0, 'network', error instanceof Error ? error.message : 'Network error');
  }
  if (!response.ok) throw await parseError(response);
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export function fetchShareView(linkToken: string, signal?: AbortSignal): Promise<ShareGuestView> {
  return requestJson<ShareGuestView>('/api/s/share', { linkToken, signal });
}

export async function fetchSnapshotPdf(linkToken: string, snapshotId: string, signal?: AbortSignal): Promise<Uint8Array> {
  let response: Response;
  try {
    response = await fetch(`/api/s/snapshots/${encodeURIComponent(snapshotId)}/pdf`, {
      method: 'GET',
      headers: buildHeaders(linkToken),
      credentials: 'omit',
      cache: 'no-store',
      signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ShareApiError(0, 'network', error instanceof Error ? error.message : 'Network error');
  }
  if (!response.ok) throw await parseError(response);
  return new Uint8Array(await response.arrayBuffer());
}

export function createParticipant(linkToken: string, displayName: string): Promise<ShareParticipantCreateResponse> {
  const body: ShareParticipantCreateRequest = { displayName };
  return requestJson<ShareParticipantCreateResponse>('/api/s/participants', {
    method: 'POST',
    linkToken,
    body,
  });
}

export function renameParticipant(
  linkToken: string,
  participantToken: string,
  displayName: string,
): Promise<{ participantId: string; displayName: string }> {
  return requestJson<{ participantId: string; displayName: string }>('/api/s/participants/me', {
    method: 'PATCH',
    linkToken,
    participantToken,
    body: { displayName },
  });
}

/**
 * The relay answers not_found alike for an unknown link, an unknown participant
 * and a missing comment, so it does not reveal which token is wrong. Asking with
 * the link alone, then with the participant, tells the caller which one it was.
 * Other errors (revoked, offline) are thrown.
 */
export async function diagnoseNotFound(linkToken: string, participantToken: string): Promise<'link' | 'participant' | 'resource'> {
  const notFound = (error: unknown) => error instanceof ShareApiError && error.code === 'not_found';
  try {
    await fetchShareView(linkToken);
  } catch (error) {
    if (notFound(error)) return 'link';
    throw error;
  }
  try {
    await requestJson<ShareGuestCommentsResponse>('/api/s/comments?limit=1', { linkToken, participantToken });
  } catch (error) {
    if (notFound(error)) return 'participant';
    throw error;
  }
  return 'resource';
}

export async function listAllComments(
  linkToken: string,
  participantToken: string,
  signal?: AbortSignal,
): Promise<ShareGuestComment[]> {
  const collected: ShareGuestComment[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  for (;;) {
    const query: string = cursor
      ? `?after=${encodeURIComponent(cursor)}&limit=${SHARE_LIMITS.pageSize}`
      : `?limit=${SHARE_LIMITS.pageSize}`;
    const page: ShareGuestCommentsResponse = await requestJson<ShareGuestCommentsResponse>(`/api/s/comments${query}`, {
      linkToken,
      participantToken,
      signal,
    });
    collected.push(...page.comments);
    if (!page.next || seenCursors.has(page.next)) break;
    seenCursors.add(page.next);
    cursor = page.next;
  }
  return collected;
}

export function putCreateComment(
  linkToken: string,
  participantToken: string,
  clientId: string,
  payload: ShareGuestCommentCreate,
): Promise<ShareGuestComment> {
  return requestJson<ShareGuestComment>(`/api/s/comments/${encodeURIComponent(clientId)}`, {
    method: 'PUT',
    linkToken,
    participantToken,
    body: payload,
  });
}

export function putEditComment(
  linkToken: string,
  participantToken: string,
  clientId: string,
  payload: ShareGuestCommentEdit,
): Promise<ShareGuestComment> {
  return requestJson<ShareGuestComment>(`/api/s/comments/${encodeURIComponent(clientId)}`, {
    method: 'PUT',
    linkToken,
    participantToken,
    body: payload,
  });
}

export function deleteComment(
  linkToken: string,
  participantToken: string,
  clientId: string,
  revision: number,
): Promise<void> {
  return requestJson<void>(`/api/s/comments/${encodeURIComponent(clientId)}?revision=${encodeURIComponent(String(revision))}`, {
    method: 'DELETE',
    linkToken,
    participantToken,
  });
}
