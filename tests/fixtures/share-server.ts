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

interface Snapshot { snapshotId: string; uploadId: string; version: number; status: 'pending' | 'ready' | 'failed'; byteSize: number; sha256: string; pageCount: number; createdAt: string; pdf?: Buffer }
interface Participant { participantId: string; tokenHash: string; displayName: string; seq: number; lastSeenAt: string }
interface Comment extends ShareCommentState { clientId: string; seq: number }
interface Share {
  shareId: string; ownerUserId: string; title: string; authorName: string | null; status: 'active' | 'revoked'; acceptingComments: boolean;
  linkTokenHash: string; authorKeyHash: string; nextSeq: number; createdAt: string; expiresAt: string; revokedAt: string | null;
  snapshots: Snapshot[]; participants: Participant[]; comments: Comment[];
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

  /** The Share Worker's cron: a snapshot left pending for a day fails, and its upload can no longer finish. */
  collect() {
    for (const share of this.shares.values())
      for (const snapshot of share.snapshots) if (snapshot.status === 'pending' && Date.parse(snapshot.createdAt) <= this.now() - 86_400_000) snapshot.status = 'failed';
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

  private error(status: number, code: string, error = code, current?: ShareGuestComment) { return { status, body: { error, code, ...(current ? { current } : {}) } }; }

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
      const share: Share = { shareId, ownerUserId: user, title, authorName: body.authorName ?? null, status: 'active', acceptingComments: true,
        linkTokenHash: hash(linkToken), authorKeyHash: hash(authorKey), nextSeq: 0, createdAt: now, expiresAt: new Date(this.now() + days * 86_400_000).toISOString(), revokedAt: null, snapshots: [], participants: [], comments: [] };
      this.shares.set(shareId, share);
      return { status: 201, body: { shareId, authorKey, linkToken, shareOrigin: this.origin, linkUrl: `https://papilot.ai/s/#${linkToken}`, directLinkUrl: `${this.origin}/s/#${linkToken}`, expiresAt: share.expiresAt } };
    }
    const author = /^\/api\/author\/shares\/([^/]+)(\/.*)?$/.exec(path);
    if (author) {
      const share = this.shares.get(decodeURIComponent(author[1]));
      const key = String(headers.authorization || '').replace(/^Bearer /, '');
      if (!share || share.authorKeyHash !== hash(key)) return this.error(404, 'not_found');
      return this.authorRoute(share, method, author[2] || '', url, raw, json);
    }
    if (path.startsWith('/api/s/')) return this.guestRoute(method, path.slice('/api/s'.length), url, headers, json);
    return this.error(404, 'not_found');
  }

  view(share: Share): ShareAuthorView {
    return {
      shareId: share.shareId, title: share.title, authorName: share.authorName, status: this.status(share), acceptingComments: share.acceptingComments,
      createdAt: share.createdAt, expiresAt: share.expiresAt,
      snapshots: share.snapshots.map(({ pdf: _pdf, ...snapshot }) => snapshot),
      participants: share.participants.map(p => ({ participantId: p.participantId, displayName: p.displayName, commentCount: share.comments.filter(c => c.participantId === p.participantId && !c.deletedAt).length, lastSeenAt: p.lastSeenAt })),
    };
  }

  private authorRoute(share: Share, method: string, rest: string, url: URL, raw: Buffer, json: () => Record<string, any>): { status: number; body?: unknown } {
    const ended = this.status(share);
    const mutating = !(method === 'GET');
    if (mutating && ended !== 'active') return this.error(410, ended);
    if (rest === '' && method === 'GET') return { status: 200, body: this.view(share) };
    if (rest === '' && method === 'PATCH') {
      const body = json();
      if (typeof body.title === 'string') share.title = body.title;
      if (typeof body.acceptingComments === 'boolean') share.acceptingComments = body.acceptingComments;
      if (typeof body.expiresAt === 'string') share.expiresAt = body.expiresAt;
      return { status: 200, body: this.view(share) };
    }
    if (rest === '/snapshots' && method === 'POST') {
      const body = json();
      const existing = share.snapshots.find(s => s.uploadId === body.uploadId);
      if (existing) {
        if (existing.byteSize !== body.byteSize || existing.sha256 !== body.sha256 || existing.pageCount !== body.pageCount) return this.error(409, 'upload_conflict');
        return { status: 200, body: { snapshotId: existing.snapshotId, uploadId: existing.uploadId, version: existing.version, status: existing.status } };
      }
      if (body.byteSize > SHARE_LIMITS.pdfBytes) return this.error(413, 'too_large');
      if (share.snapshots.filter(s => s.status !== 'failed').length >= SHARE_LIMITS.snapshotsPerShare) return this.error(429, 'quota_exceeded');
      const snapshot: Snapshot = { snapshotId: id('snp_'), uploadId: body.uploadId, version: Math.max(0, ...share.snapshots.map(s => s.version)) + 1, status: 'pending',
        byteSize: body.byteSize, sha256: body.sha256, pageCount: body.pageCount, createdAt: new Date(this.now()).toISOString() };
      share.snapshots.push(snapshot);
      return { status: 201, body: { snapshotId: snapshot.snapshotId, uploadId: snapshot.uploadId, version: snapshot.version, status: snapshot.status } };
    }
    const upload = /^\/snapshots\/([^/]+)\/pdf$/.exec(rest);
    if (upload && method === 'PUT') {
      const snapshot = share.snapshots.find(s => s.snapshotId === upload[1]);
      if (!snapshot) return this.error(404, 'not_found');
      if (snapshot.status === 'ready') return { status: 200, body: { snapshotId: snapshot.snapshotId, uploadId: snapshot.uploadId, version: snapshot.version, status: 'ready', byteSize: snapshot.byteSize, sha256: snapshot.sha256 } };
      if (snapshot.status !== 'pending') return this.error(409, 'upload_conflict');
      if (raw.length !== snapshot.byteSize || createHash('sha256').update(raw).digest('hex') !== snapshot.sha256) return this.error(400, 'hash_mismatch');
      if (raw.subarray(0, 5).toString('latin1') !== '%PDF-') return this.error(400, 'not_pdf');
      Object.assign(snapshot, { status: 'ready', pdf: raw });
      return { status: 200, body: { snapshotId: snapshot.snapshotId, uploadId: snapshot.uploadId, version: snapshot.version, status: 'ready', byteSize: snapshot.byteSize, sha256: snapshot.sha256 } };
    }
    if (rest === '/changes' && method === 'GET') {
      const after = Number(url.searchParams.get('after') || 0), limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit') || 500)));
      const rows: ShareChange[] = [
        ...share.comments.filter(c => c.seq > after).map(c => ({ type: 'comment' as const, seq: c.seq, comment: this.state(c) })),
        ...share.participants.filter(p => p.seq > after).map(p => ({ type: 'participant' as const, seq: p.seq, participant: { participantId: p.participantId, displayName: p.displayName } })),
      ].sort((a, b) => a.seq - b.seq);
      const changes = rows.slice(0, limit);
      const referenced = new Set(changes.flatMap(change => change.type === 'comment' ? [change.comment.participantId] : []));
      return { status: 200, body: {
        changes, cursor: changes.length ? changes.at(-1)!.seq : after, more: rows.length > limit,
        participants: share.participants.filter(p => referenced.has(p.participantId)).map(p => ({ participantId: p.participantId, displayName: p.displayName })),
      } };
    }
    if (rest === '/rotate-link' && method === 'POST') {
      const linkToken = secret(16);
      share.linkTokenHash = hash(linkToken);
      return { status: 200, body: { linkToken, linkUrl: `https://papilot.ai/s/#${linkToken}`, directLinkUrl: `${this.origin}/s/#${linkToken}` } };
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
    const ready = share.snapshots.filter(s => s.status === 'ready').sort((a, b) => b.version - a.version)[0];
    if (rest === '/share' && method === 'GET') return { status: 200, body: { shareId: share.shareId, title: share.title, authorName: share.authorName, status, acceptingComments: share.acceptingComments, expiresAt: share.expiresAt, snapshot: ready ? { snapshotId: ready.snapshotId, version: ready.version, byteSize: ready.byteSize, pageCount: ready.pageCount, createdAt: ready.createdAt } : null } };
    const writes = method !== 'GET';
    if (writes && !share.acceptingComments) return this.error(403, 'closed');
    if (rest === '/participants' && method === 'POST') {
      const participantToken = secret(), participant: Participant = { participantId: id('prt_'), tokenHash: hash(participantToken), displayName: String(json().displayName).slice(0, 80), seq: this.bump(share), lastSeenAt: new Date(this.now()).toISOString() };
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
      if (!existing || existing.deletedAt) return { status: 204 };
      if (Number(url.searchParams.get('revision')) !== existing.revision) return this.error(409, 'revision_conflict', 'revision_conflict', this.guest(existing));
      Object.assign(existing, { revision: existing.revision + 1, deletedAt: now, updatedAt: now, seq: this.bump(share) });
      return { status: 204 };
    }
    if (method !== 'PUT') return this.error(404, 'not_found');
    const body = json();
    if (existing?.deletedAt) return this.error(409, 'deleted');
    if (body.baseRevision !== undefined) {
      if (!existing) return this.error(404, 'not_found');
      if (body.baseRevision !== existing.revision) return this.error(409, 'revision_conflict', 'revision_conflict', this.guest(existing));
      Object.assign(existing, { body: String(body.body), revision: existing.revision + 1, updatedAt: now, seq: this.bump(share) });
      return { status: 200, body: this.guest(existing) };
    }
    if (existing) {
      const same = existing.snapshotId === body.snapshotId && existing.page === body.page && existing.body === body.body && JSON.stringify(existing.rect) === JSON.stringify(body.rect);
      return same ? { status: 200, body: this.guest(existing) } : this.error(409, 'revision_conflict', 'revision_conflict', this.guest(existing));
    }
    const snapshot = share.snapshots.find(s => s.snapshotId === body.snapshotId);
    if (!snapshot || snapshot !== ready) return this.error(409, 'stale_snapshot');
    if (!Number.isInteger(body.page) || body.page < 0 || body.page >= snapshot.pageCount) return this.error(400, 'invalid_request');
    const comment: Comment = { commentId: id('cmt_'), clientId, snapshotId: snapshot.snapshotId, participantId: participant.participantId, kind: (body.kind ?? null) as ShareCommentKind,
      page: body.page, rect: body.rect as ShareRect, rects: (body.rects ?? []) as ShareRect[], quote: String(body.quote ?? ''), body: String(body.body ?? ''), revision: 1,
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
  async snapshot() { return (await this.call('GET', '/share')).body.snapshot as { snapshotId: string; pageCount: number } | null; }
  async comment(input: { page: number; rect: ShareRect; rects?: ShareRect[]; body: string; quote?: string; kind?: ShareCommentKind; snapshotId?: string }) {
    const snapshotId = input.snapshotId ?? (await this.snapshot())!.snapshotId, clientId = randomUUID();
    const result = await this.call('PUT', `/comments/${clientId}`, { snapshotId, kind: input.kind ?? null, page: input.page, rect: input.rect, rects: input.rects ?? [input.rect], quote: input.quote ?? '', body: input.body });
    return { clientId, ...result };
  }
  edit(clientId: string, body: string, baseRevision: number) { return this.call('PUT', `/comments/${clientId}`, { body, baseRevision }); }
  remove(clientId: string, revision: number) { return this.call('DELETE', `/comments/${clientId}?revision=${revision}`); }
}
