// An in-memory share service that follows docs/share-links.md: Relay's
// account-authenticated share creation, the Share Worker's author API and the
// guest API reviewers use. Tests drive reviewers through the guest API and
// can make a request fail, or succeed on the server while its answer is lost.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import type {
  ShareAuthorView, ShareChange, ShareCommentKind, ShareCommentState, ShareGuestComment, ShareRect, ShareStatus,
} from '../../src/share-contract.ts';
import { SHARE_LIMITS } from '../../src/share-contract.ts';
import { listenForFetch } from './loopback.ts';

const secret = (bytes = 32) => randomBytes(bytes).toString('base64url');
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const id = (prefix: string) => prefix + randomBytes(13).toString('hex').slice(0, 20);

interface Pdf { byteSize: number; sha256: string; pageCount: number; bytes: Buffer }
interface Participant { participantId: string; tokenHash: string; displayName: string; email: unknown; seq: number; lastSeenAt: string }
interface Comment extends ShareCommentState { clientId: string; seq: number }
interface Share {
  shareId: string; ownerUserId: string; title: string; authorName: string | null; status: 'active' | 'revoked';
  linkTokenHash: string; authorKeyHash: string; nextSeq: number; createdAt: string; expiresAt: string; revokedAt: string | null;
  pdf: Pdf | null; participants: Participant[]; comments: Comment[];
}

type Fault = { method: string; path: RegExp; mode: 'fail' | 'drop'; status?: number; times: number; skip: number };

export class FakeShareServer {
  shares = new Map<string, Share>();
  /** Requests as `METHOD path` (no query), with the Authorization header seen. */
  requests: { method: string; path: string; authorization: string }[] = [];
  /** Bearer tokens Relay accepts for share creation. */
  accounts = new Map<string, string>([['papilot-share-dev', 'user_dev']]);
  private faults: Fault[] = [];
  private server = http.createServer((request, response) => { void this.handle(request, response); });
  origin = '';
  now = () => Date.now();
  /** Runs after a request is handled and before its answer is sent, as a concurrent client would. */
  afterRoute?: (method: string, path: string) => Promise<void> | void;

  /** Set to answer new shares with a link that opens somewhere else. */
  linkOrigin: string | undefined;
  async start() {
    const port = await listenForFetch(this.server);
    this.origin = `http://127.0.0.1:${port}`;
    return this;
  }
  close() { this.server.closeAllConnections(); return new Promise<void>(resolve => this.server.close(() => resolve())); }

  /** After `skip` matching requests, the next `times` fail with `status`, or ('drop') succeed with their answer lost. */
  fault(method: string, path: RegExp, mode: 'fail' | 'drop', options: { times?: number; status?: number; skip?: number } = {}) {
    this.faults.push({ method, path, mode, status: options.status ?? 503, times: options.times ?? 1, skip: options.skip ?? 0 });
  }

  private status(share: Share): ShareStatus {
    if (share.status === 'revoked') return 'revoked';
    return Date.parse(share.expiresAt) <= this.now() ? 'expired' : 'active';
  }
  private bump(share: Share) { share.nextSeq += 1; return share.nextSeq; }

  private async handle(request: http.IncomingMessage, response: http.ServerResponse) {
    const url = new URL(request.url || '/', 'http://localhost');
    const method = request.method || 'GET', authorization = String(request.headers.authorization || '');
    this.requests.push({ method, path: url.pathname, authorization });
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    let fault = this.faults.find(item => item.times > 0 && item.method === method && item.path.test(url.pathname));
    if (fault && fault.skip > 0) { fault.skip--; fault = undefined; }
    if (fault?.mode === 'fail') { fault.times--; return this.send(response, fault.status!, { error: 'Injected failure', code: 'rate_limited' }); }
    let result: { status: number; body?: unknown };
    try { result = this.route(method, url, request.headers, raw); }
    catch (error) { result = { status: 500, body: { error: String(error), code: 'invalid_request' } }; }
    await this.afterRoute?.(method, url.pathname);
    if (fault?.mode === 'drop') { fault.times--; request.socket.destroy(); return; }
    this.send(response, result.status, result.body);
  }

  private send(response: http.ServerResponse, status: number, body?: unknown) {
    response.statusCode = status;
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    if (body === undefined || status === 204) return response.end();
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.end(JSON.stringify(body));
  }

  private error(status: number, code: string, error = code) { return { status, body: { error, code } }; }

  private route(method: string, url: URL, headers: http.IncomingHttpHeaders, raw: Buffer): { status: number; body?: unknown } {
    const path = url.pathname;
    const json = () => (raw.length ? JSON.parse(raw.toString('utf8')) : {}) as Record<string, any>;
    if (path === '/v1/client/shares' && method === 'POST') {
      const user = this.accounts.get(String(headers.authorization || '').replace(/^Bearer /, ''));
      if (!user) return { status: 401, body: { error: { code: 'auth_invalid', message: 'Invalid credentials' } } };
      const body = json(), title = String(body.title || '').trim();
      if (!title || title.length > SHARE_LIMITS.titleChars) return this.error(400, 'invalid_request');
      const days = body.expiresInDays ?? 30;
      if (!Number.isInteger(days) || days < 1 || days > 90) return this.error(400, 'invalid_request');
      const linkToken = secret(16), authorKey = secret(), shareId = id('shr_'), now = new Date(this.now()).toISOString();
      const share: Share = { shareId, ownerUserId: user, title, authorName: body.authorName ?? null, status: 'active',
        linkTokenHash: hash(linkToken), authorKeyHash: hash(authorKey), nextSeq: 0, createdAt: now, expiresAt: new Date(this.now() + days * 86_400_000).toISOString(), revokedAt: null, pdf: null, participants: [], comments: [] };
      this.shares.set(shareId, share);
      return { status: 201, body: { shareId, authorKey, shareOrigin: this.origin, linkUrl: `${this.linkOrigin ?? this.origin}/#${linkToken}`, expiresAt: share.expiresAt } };
    }
    const author = /^\/api\/author\/shares\/([^/]+)(\/.*)?$/.exec(path);
    if (author) {
      const share = this.shares.get(decodeURIComponent(author[1]));
      const key = String(headers.authorization || '').replace(/^Bearer /, '');
      if (!share || share.authorKeyHash !== hash(key)) return this.error(404, 'not_found');
      return this.authorRoute(share, method, author[2] || '', url, headers, raw);
    }
    if (path.startsWith('/api/s/')) return this.guestRoute(method, path.slice('/api/s'.length), url, headers, json);
    return this.error(404, 'not_found');
  }

  view(share: Share): ShareAuthorView {
    return {
      shareId: share.shareId, title: share.title, authorName: share.authorName, status: this.status(share),
      createdAt: share.createdAt, expiresAt: share.expiresAt,
      pdf: share.pdf ? { byteSize: share.pdf.byteSize, sha256: share.pdf.sha256, pageCount: share.pdf.pageCount } : null,
      participants: share.participants.map(p => ({ ...this.person(p), commentCount: share.comments.filter(c => c.participantId === p.participantId && !c.deletedAt).length, lastSeenAt: p.lastSeenAt })),
    };
  }

  // `email` is whatever a test gave the reviewer, so a test can also send what the service never would.
  private person(p: Participant) { return { participantId: p.participantId, displayName: p.displayName, email: p.email as string | null }; }

  /** A reviewer signs in (their account's address) or their account is deleted (null), as the service records it. */
  account(shareId: string, participantId: string, email: unknown) {
    const share = this.shares.get(shareId)!, participant = share.participants.find(p => p.participantId === participantId)!;
    participant.email = email;
    participant.seq = this.bump(share);
  }

  /** A reviewer signs in where they had commented as a guest: the guest's comments move to their account's participant, and the guest is gone. */
  merge(shareId: string, guestId: string, intoId: string) {
    const share = this.shares.get(shareId)!;
    for (const comment of share.comments.filter(c => c.participantId === guestId).sort((a, b) => a.seq - b.seq)) Object.assign(comment, { participantId: intoId, seq: this.bump(share) });
    share.participants = share.participants.filter(p => p.participantId !== guestId);
  }

  private authorRoute(share: Share, method: string, rest: string, url: URL, headers: http.IncomingHttpHeaders, raw: Buffer): { status: number; body?: unknown } {
    const ended = this.status(share);
    if (method !== 'GET' && ended !== 'active') return this.error(410, ended);
    if (rest === '' && method === 'GET') return { status: 200, body: this.view(share) };
    if (rest === '/pdf' && method === 'PUT') {
      const sha256 = String(headers['x-pdf-sha256'] || ''), pageCount = Number(headers['x-pdf-pages']);
      if (!/^[0-9a-f]{64}$/.test(sha256) || !Number.isInteger(pageCount) || pageCount < 1) return this.error(400, 'invalid_request');
      if (raw.length > SHARE_LIMITS.pdfBytes) return this.error(413, 'too_large');
      if (share.pdf) return share.pdf.sha256 === sha256 ? { status: 200, body: { byteSize: share.pdf.byteSize, sha256, pageCount: share.pdf.pageCount } } : this.error(409, 'upload_conflict');
      if (createHash('sha256').update(raw).digest('hex') !== sha256) return this.error(400, 'hash_mismatch');
      if (raw.subarray(0, 5).toString('latin1') !== '%PDF-') return this.error(400, 'not_pdf');
      share.pdf = { byteSize: raw.length, sha256, pageCount, bytes: raw };
      return { status: 200, body: { byteSize: raw.length, sha256, pageCount } };
    }
    if (rest === '/changes' && method === 'GET') {
      const after = Number(url.searchParams.get('after') || 0), limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit') || 500)));
      const rows: ShareChange[] = [
        ...share.comments.filter(c => c.seq > after).map(c => ({ type: 'comment' as const, seq: c.seq, comment: this.state(c) })),
        ...share.participants.filter(p => p.seq > after).map(p => ({ type: 'participant' as const, seq: p.seq, participant: this.person(p) })),
      ].sort((a, b) => a.seq - b.seq);
      const changes = rows.slice(0, limit);
      const referenced = new Set(changes.flatMap(change => change.type === 'comment' ? [change.comment.participantId] : []));
      return { status: 200, body: {
        changes, cursor: changes.length ? changes.at(-1)!.seq : after, more: rows.length > limit,
        participants: share.participants.filter(p => referenced.has(p.participantId)).map(p => this.person(p)),
      } };
    }
    if (rest === '/revoke' && method === 'POST') {
      share.status = 'revoked';
      share.revokedAt = new Date(this.now()).toISOString();
      return { status: 204 };
    }
    return this.error(404, 'not_found');
  }

  private state(c: Comment): ShareCommentState {
    const { clientId: _client, seq: _seq, ...state } = c;
    return state;
  }
  private guest(c: Comment): ShareGuestComment {
    const { participantId: _p, deletedAt: _d, seq: _s, ...rest } = c;
    return rest;
  }

  private guestRoute(method: string, rest: string, url: URL, headers: http.IncomingHttpHeaders, json: () => Record<string, any>): { status: number; body?: unknown } {
    const token = String(headers['x-share-token'] || '');
    const share = [...this.shares.values()].find(s => s.linkTokenHash === hash(token));
    if (!share) return this.error(404, 'not_found');
    const status = this.status(share);
    if (status !== 'active') return this.error(410, status);
    if (rest === '/share' && method === 'GET') return { status: 200, body: { shareId: share.shareId, title: share.title, authorName: share.authorName, expiresAt: share.expiresAt, pdf: share.pdf ? { byteSize: share.pdf.byteSize, pageCount: share.pdf.pageCount } : null } };
    if (rest === '/participants' && method === 'POST') {
      const participantToken = secret(), participant: Participant = { participantId: id('prt_'), tokenHash: hash(participantToken), displayName: String(json().displayName).slice(0, 80), email: null, seq: this.bump(share), lastSeenAt: new Date(this.now()).toISOString() };
      share.participants.push(participant);
      return { status: 201, body: { participantId: participant.participantId, participantToken, displayName: participant.displayName } };
    }
    const participant = share.participants.find(p => p.tokenHash === hash(String(headers['x-participant-token'] || '')));
    if (!participant) return this.error(404, 'not_found');
    if (rest === '/participants/me' && method === 'PATCH') {
      participant.displayName = String(json().displayName).slice(0, 80);
      participant.seq = this.bump(share);
      return { status: 200, body: { participantId: participant.participantId, displayName: participant.displayName } };
    }
    const match = /^\/comments\/([^/]+)$/.exec(rest);
    if (!match) return this.error(404, 'not_found');
    const clientId = decodeURIComponent(match[1]);
    const existing = share.comments.find(c => c.participantId === participant.participantId && c.clientId === clientId);
    const now = new Date(this.now()).toISOString();
    if (method === 'DELETE') {
      if (!existing) return this.error(404, 'not_found');
      if (!existing.deletedAt) Object.assign(existing, { body: '', quote: '', deletedAt: now, updatedAt: now, seq: this.bump(share) });
      return { status: 204 };
    }
    if (method !== 'PUT') return this.error(404, 'not_found');
    const body = json();
    if (existing?.deletedAt) return this.error(409, 'deleted');
    if (existing) {
      // Only the text changes; the same text again records no change.
      if (existing.body !== String(body.body ?? '')) Object.assign(existing, { body: String(body.body ?? ''), updatedAt: now, seq: this.bump(share) });
      return { status: 200, body: this.guest(existing) };
    }
    if (!share.pdf || !Number.isInteger(body.page) || body.page < 0 || body.page >= share.pdf.pageCount) return this.error(400, 'invalid_request');
    const comment: Comment = { commentId: id('cmt_'), clientId, participantId: participant.participantId, kind: (body.kind ?? null) as ShareCommentKind,
      page: body.page, rect: body.rect as ShareRect, rects: (body.rects ?? []) as ShareRect[], quote: String(body.quote ?? ''), body: String(body.body ?? ''),
      createdAt: now, updatedAt: now, deletedAt: null, seq: this.bump(share) };
    share.comments.push(comment);
    return { status: 201, body: this.guest(comment) };
  }

  /** The link token of a share, from its link URL. */
  static token(linkUrl: string) { return new URL(linkUrl).hash.slice(1); }
}

/** A reviewer's browser, talking to the guest API as the viewer would. */
export class FakeReviewer {
  participantToken = '';
  participantId = '';
  constructor(private server: FakeShareServer, private linkToken: string) {}
  private async call(method: string, path: string, body?: unknown) {
    const response = await fetch(`${this.server.origin}/api/s${path}`, {
      method, headers: { 'x-share-token': this.linkToken, ...(this.participantToken ? { 'x-participant-token': this.participantToken } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }
  async join(displayName: string) {
    const { body } = await this.call('POST', '/participants', { displayName });
    this.participantToken = body.participantToken;
    this.participantId = body.participantId;
    return this;
  }
  rename(displayName: string) { return this.call('PATCH', '/participants/me', { displayName }); }
  async comment(input: { page: number; rect: ShareRect; rects?: ShareRect[]; body: string; quote?: string; kind?: ShareCommentKind }) {
    const clientId = randomUUID();
    return { clientId, ...await this.save(clientId, input) };
  }
  private marks = new Map<string, object>();
  private save(clientId: string, input: { page: number; rect: ShareRect; rects?: ShareRect[]; body: string; quote?: string; kind?: ShareCommentKind }) {
    const mark = { kind: input.kind ?? null, page: input.page, rect: input.rect, rects: input.rects ?? [input.rect], quote: input.quote ?? '' };
    this.marks.set(clientId, mark);
    return this.call('PUT', `/comments/${clientId}`, { ...mark, body: input.body });
  }
  /** Saves new text for a comment, as the viewer does: the mark again, with the text. */
  edit(clientId: string, body: string) { return this.call('PUT', `/comments/${clientId}`, { ...this.marks.get(clientId), body }); }
  remove(clientId: string) { return this.call('DELETE', `/comments/${clientId}`); }
}
