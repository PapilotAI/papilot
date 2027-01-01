// An in-memory share service that follows docs/share-links.md: Relay's
// account-authenticated share creation, the Share Worker's author API
// (versions of the PDF, placements, the view and the feed of what reviewers
// sent) and as much of the guest API as a reviewer needs to write, change,
// delete and send comments on a version. Tests drive reviewers through the
// guest API and can make a request fail, or succeed on the server while its
// answer is lost.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import type {
  ShareAuthorView, ShareChange, ShareCommentKind, ShareCommentState, ShareGuestComment, ShareGuestCommentsResponse, ShareGuestPlacement, ShareGuestView,
  ShareRect, ShareSendResponse, ShareStatus, ShareVersion,
} from '../../src/share-contract.ts';
import { SHARE_LIMITS } from '../../src/share-contract.ts';
import { listenForFetch } from './loopback.ts';

const secret = (bytes = 32) => randomBytes(bytes).toString('base64url');
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const id = (prefix: string) => prefix + randomBytes(13).toString('hex').slice(0, 20);
const validRect = (rect: unknown): rect is ShareRect => Array.isArray(rect) && rect.length === 4 && rect.every(value => typeof value === 'number' && Number.isFinite(value))
  && 0 <= rect[0] && rect[0] <= rect[2] && rect[2] <= 1 && 0 <= rect[1] && rect[1] <= rect[3] && rect[3] <= 1;

interface Version extends ShareVersion { bytes: Buffer }
/** `seq` is null until the reviewer's first send: the author does not see them before. */
interface Participant { participantId: string; tokenHash: string; displayName: string; email: unknown; seq: number | null }
/**
 * A comment as the reviewer has it (`body`, `deleted`) and as the author has it: `seq` is null and `sentBody` too until
 * it is sent, and `sentDeleted` says the author has its deletion. `placements` is where the author's Papilot found it
 * in other versions.
 */
interface Comment {
  commentId: string; clientId: string; participantId: string; version: number;
  kind: ShareCommentKind; page: number; rect: ShareRect; rects: ShareRect[]; quote: string; body: string;
  createdAt: string; updatedAt: string; deleted: boolean;
  seq: number | null; sentBody: string | null; sentDeleted: boolean; sentAt: string | null;
  placements: ShareGuestPlacement[];
}
interface Share {
  shareId: string; ownerUserId: string; title: string; authorName: string | null; status: 'active' | 'revoked';
  linkTokenHash: string; authorKeyHash: string; nextSeq: number; createdAt: string; expiresAt: string; revokedAt: string | null;
  versions: Version[]; participants: Participant[]; comments: Comment[];
}

type Fault = { method: string; path: RegExp; mode: 'fail' | 'drop'; status?: number; times: number; skip: number };
type Result = { status: number; body?: unknown };

export class FakeShareServer {
  shares = new Map<string, Share>();
  /** Requests as `METHOD path` (no query), with the Authorization header seen, and how many placements a placements request carried. */
  requests: { method: string; path: string; authorization: string; placements?: number }[] = [];
  /** Bearer tokens Relay accepts for share creation. */
  accounts = new Map<string, string>([['papilot-share-dev', 'user_dev']]);
  /** The bytes of PDFs one account may keep, over all versions of its shares. */
  storageLimit: number = SHARE_LIMITS.storedBytesPerAccount;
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
  // Takes `size` consecutive numbers of the share's counter and returns the first.
  private take(share: Share, size = 1) { share.nextSeq += size; return share.nextSeq - size + 1; }

  private async handle(request: http.IncomingMessage, response: http.ServerResponse) {
    const url = new URL(request.url || '/', 'http://localhost');
    const method = request.method || 'GET', authorization = String(request.headers.authorization || '');
    const seen: FakeShareServer['requests'][number] = { method, path: url.pathname, authorization };
    this.requests.push(seen);
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    if (method === 'PUT' && url.pathname.endsWith('/placements')) try { seen.placements = JSON.parse(raw.toString('utf8')).placements.length; } catch { /* Refused below. */ }
    let fault = this.faults.find(item => item.times > 0 && item.method === method && item.path.test(url.pathname));
    if (fault && fault.skip > 0) { fault.skip--; fault = undefined; }
    if (fault?.mode === 'fail') { fault.times--; return this.send(response, fault.status!, { error: 'Injected failure', code: 'rate_limited' }); }
    let result: Result;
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

  private error(status: number, code: string, error = code): Result { return { status, body: { error, code } }; }

  private route(method: string, url: URL, headers: http.IncomingHttpHeaders, raw: Buffer): Result {
    const path = url.pathname;
    const json = () => (raw.length ? JSON.parse(raw.toString('utf8')) : {}) as Record<string, any>;
    if (path === '/v1/client/shares' && method === 'POST') {
      const user = this.accounts.get(String(headers.authorization || '').replace(/^Bearer /, ''));
      if (!user) return { status: 401, body: { error: { code: 'auth_invalid', message: 'Invalid credentials' } } };
      const body = json(), title = String(body.title || '').trim();
      if (!title || title.length > SHARE_LIMITS.titleChars) return this.error(400, 'invalid_request');
      const days = body.expiresInDays ?? 30;
      if (!Number.isInteger(days) || days < 1 || days > 90) return this.error(400, 'invalid_request');
      // A share holds room for its first PDF from the moment it is created.
      if (this.storedBytes(user) + SHARE_LIMITS.pdfBytes > this.storageLimit) return this.error(429, 'quota_exceeded');
      const linkToken = secret(16), authorKey = secret(), shareId = id('shr_'), now = new Date(this.now()).toISOString();
      const share: Share = { shareId, ownerUserId: user, title, authorName: body.authorName ?? null, status: 'active',
        linkTokenHash: hash(linkToken), authorKeyHash: hash(authorKey), nextSeq: 0, createdAt: now, expiresAt: new Date(this.now() + days * 86_400_000).toISOString(), revokedAt: null, versions: [], participants: [], comments: [] };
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
    if (path.startsWith('/api/s/')) return this.guestRoute(method, path.slice('/api/s'.length), headers, json);
    return this.error(404, 'not_found');
  }

  /** The bytes an account keeps: every version of its shares, and the largest PDF allowed for a live share that waits for its first. */
  private storedBytes(owner: string) {
    let bytes = 0;
    for (const share of this.shares.values()) {
      if (share.ownerUserId !== owner) continue;
      if (share.versions.length) bytes += share.versions.reduce((sum, version) => sum + version.pdf.byteSize, 0);
      else if (this.status(share) === 'active') bytes += SHARE_LIMITS.pdfBytes;
    }
    return bytes;
  }

  private versionView({ bytes: _bytes, ...version }: Version): ShareVersion { return version; }

  /** What the author reads: the versions, and the reviewers who have sent with the comments they sent and did not take back. */
  view(share: Share): ShareAuthorView {
    return {
      shareId: share.shareId, title: share.title, authorName: share.authorName, status: this.status(share),
      createdAt: share.createdAt, expiresAt: share.expiresAt, versions: share.versions.map(version => this.versionView(version)),
      // In the order of their ids, which are random.
      participants: share.participants.filter(p => p.seq !== null).sort((a, b) => a.participantId < b.participantId ? -1 : 1)
        .map(p => ({ ...this.person(p), commentCount: share.comments.filter(c => c.participantId === p.participantId && c.seq !== null && !c.sentDeleted).length })),
    };
  }

  // `email` is whatever a test gave the reviewer, so a test can also send what the service never would.
  private person(p: Participant) { return { participantId: p.participantId, displayName: p.displayName, email: p.email as string | null }; }

  /**
   * A reviewer signs in (their account's address) or their account is deleted (null), as the service records it:
   * an author who has the reviewer learns of it at once, and one who has not gets them with their first send.
   */
  account(shareId: string, participantId: string, email: unknown) {
    const share = this.shares.get(shareId)!, participant = share.participants.find(p => p.participantId === participantId)!;
    participant.email = email;
    if (participant.seq !== null) participant.seq = this.take(share);
  }

  /**
   * A reviewer signs in where they had commented as a guest: the guest's comments move to their account's participant,
   * and the guest is gone. The author learns of the comments they have, each as it was sent, after the account's
   * participant when these are its first; what the guest had not sent moves without a trace.
   */
  merge(shareId: string, guestId: string, intoId: string) {
    const share = this.shares.get(shareId)!, into = share.participants.find(p => p.participantId === intoId)!;
    const moving = share.comments.filter(c => c.participantId === guestId), sent = moving.filter(c => c.seq !== null).sort((a, b) => a.seq! - b.seq!);
    if (into.seq === null && sent.length) into.seq = this.take(share);
    for (const comment of moving) comment.participantId = intoId;
    for (const comment of sent) comment.seq = this.take(share);
    share.participants = share.participants.filter(p => p.participantId !== guestId);
  }

  private authorRoute(share: Share, method: string, rest: string, url: URL, headers: http.IncomingHttpHeaders, raw: Buffer): Result {
    const status = this.status(share);
    if (rest === '' && method === 'GET') return { status: 200, body: this.view(share) };
    if (rest === '/changes' && method === 'GET') return this.changes(share, url);
    if (rest === '/revoke' && method === 'POST') {
      if (status === 'active') {
        share.status = 'revoked';
        share.revokedAt = new Date(this.now()).toISOString();
      }
      return { status: 204 };
    }
    const ofVersion = /^\/versions\/(\d+)\/(pdf|placements)$/.exec(rest);
    if (!ofVersion || method !== 'PUT') return this.error(404, 'not_found');
    // An ended share takes no new version and no placement.
    if (status !== 'active') return this.error(410, status);
    const number = Number(ofVersion[1]);
    if (!Number.isInteger(number) || number < 1 || number > 2147483647) return this.error(400, 'invalid_request');
    return ofVersion[2] === 'pdf' ? this.upload(share, number, headers, raw) : this.place(share, number, raw);
  }

  // A version is the latest plus one. One that exists answers with itself for its own PDF and refuses another.
  private upload(share: Share, number: number, headers: http.IncomingHttpHeaders, raw: Buffer): Result {
    const sha256 = String(headers['x-pdf-sha256'] || ''), pageCount = Number(headers['x-pdf-pages']), byteSize = Number(headers['content-length']);
    if (!Number.isInteger(byteSize) || byteSize < 1) return this.error(400, 'invalid_request');
    if (byteSize > SHARE_LIMITS.pdfBytes) return this.error(413, 'too_large');
    if (!/^[0-9a-f]{64}$/.test(sha256) || !Number.isInteger(pageCount) || pageCount < 1) return this.error(400, 'invalid_request');
    const stored = share.versions.find(version => version.version === number);
    if (stored) return stored.pdf.sha256 === sha256 ? { status: 200, body: this.versionView(stored) } : this.error(409, 'upload_conflict');
    if (number !== share.versions.length + 1) return this.error(400, 'invalid_request');
    // The first version takes the room its share has held since it was created.
    if (number > 1 && this.storedBytes(share.ownerUserId) + byteSize > this.storageLimit) return this.error(429, 'quota_exceeded');
    if (raw.length !== byteSize || createHash('sha256').update(raw).digest('hex') !== sha256) return this.error(400, 'hash_mismatch');
    if (raw.subarray(0, 5).toString('latin1') !== '%PDF-') return this.error(400, 'not_pdf');
    const version: Version = { version: number, createdAt: new Date(this.now()).toISOString(), pdf: { byteSize, sha256, pageCount }, bytes: raw };
    share.versions.push(version);
    return { status: 200, body: this.versionView(version) };
  }

  // Where comments made on other versions sit in this one. One placement that is refused refuses the whole request.
  private place(share: Share, number: number, raw: Buffer): Result {
    let placements: { commentId: string; page: number; rect: ShareRect; rects: ShareRect[] }[];
    try {
      placements = JSON.parse(raw.toString('utf8')).placements;
      if (!Array.isArray(placements) || !placements.every(at => at && typeof at.commentId === 'string' && Number.isInteger(at.page) && Array.isArray(at.rect) && Array.isArray(at.rects))) throw new Error('shape');
    } catch { return this.error(400, 'invalid_request'); }
    if (placements.length > SHARE_LIMITS.placementsPerRequest) return this.error(413, 'too_large');
    const on = share.versions.find(version => version.version === number);
    if (!on) return this.error(400, 'invalid_request');
    for (const at of placements) {
      if (at.rects.length > SHARE_LIMITS.rectsPerComment) return this.error(413, 'too_large');
      if (!validRect(at.rect) || !at.rects.every(validRect) || at.page < 0 || at.page >= on.pdf.pageCount) return this.error(400, 'invalid_request');
    }
    // Each names a comment of this share once, made on another version, whatever the reviewer has done with it since.
    const made = placements.map(at => share.comments.find(comment => comment.commentId === at.commentId));
    if (new Set(placements.map(at => at.commentId)).size !== placements.length || made.some(comment => !comment || comment.version === number)) return this.error(400, 'invalid_request');
    placements.forEach((at, index) => {
      const comment = made[index]!;
      comment.placements = [...comment.placements.filter(placed => placed.version !== number), { version: number, page: at.page, rect: at.rect, rects: at.rects }].sort((a, b) => a.version - b.version);
    });
    return { status: 204 };
  }

  /** Where the author's Papilot placed a share's comments, as stored: one entry per comment and version. */
  placements(shareId: string) {
    return this.shares.get(shareId)!.comments.flatMap(comment => comment.placements.map(placed => ({ commentId: comment.commentId, ...placed })));
  }

  // One window over what was sent: comments and reviewers with a number after `after`, in the order of their numbers.
  private changes(share: Share, url: URL): Result {
    const after = Number(url.searchParams.get('after') || 0), limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit') || 500)));
    const rows: ShareChange[] = [
      ...share.comments.filter(c => c.seq !== null && c.seq > after).map(c => ({ type: 'comment' as const, seq: c.seq!, comment: this.state(c) })),
      ...share.participants.filter(p => p.seq !== null && p.seq > after).map(p => ({ type: 'participant' as const, seq: p.seq!, participant: this.person(p) })),
    ].sort((a, b) => a.seq - b.seq);
    const changes = rows.slice(0, limit);
    const referenced = new Set(changes.flatMap(change => change.type === 'comment' ? [change.comment.participantId] : []));
    return { status: 200, body: {
      changes, cursor: changes.length ? changes.at(-1)!.seq : after, more: rows.length > limit,
      participants: share.participants.filter(p => referenced.has(p.participantId)).map(p => this.person(p)),
    } };
  }

  /** A comment as the author has it: what was last sent, and the time of that send. */
  private state(c: Comment): ShareCommentState {
    return { kind: c.kind, page: c.page, rect: c.rect, rects: c.rects, quote: c.quote, body: c.sentBody ?? '', commentId: c.commentId, participantId: c.participantId, version: c.version, sentAt: c.sentAt!, deleted: c.sentDeleted };
  }
  /** A reviewer's own comment as they work on it. */
  private guest(c: Comment): ShareGuestComment {
    return { kind: c.kind, page: c.page, rect: c.rect, rects: c.rects, quote: c.quote, body: c.body, commentId: c.commentId, clientId: c.clientId, version: c.version,
      createdAt: c.createdAt, updatedAt: c.updatedAt, sentAt: c.sentAt, pending: c.sentBody !== c.body, placements: c.placements };
  }
  /** What the next send delivers: a comment never sent and not deleted, one sent with another text, one sent and deleted since. */
  private unsent(c: Comment) {
    return c.seq === null ? !c.deleted : c.deleted ? !c.sentDeleted : c.body !== c.sentBody;
  }

  private guestRoute(method: string, rest: string, headers: http.IncomingHttpHeaders, json: () => Record<string, any>): Result {
    const token = String(headers['x-share-token'] || '');
    const share = [...this.shares.values()].find(s => s.linkTokenHash === hash(token));
    if (!share) return this.error(404, 'not_found');
    const status = this.status(share);
    if (status !== 'active') return this.error(410, status);
    if (rest === '/share' && method === 'GET') return { status: 200, body: { shareId: share.shareId, title: share.title, authorName: share.authorName, expiresAt: share.expiresAt,
      versions: share.versions.map(({ version, createdAt, pdf }) => ({ version, createdAt, pdf: { byteSize: pdf.byteSize, pageCount: pdf.pageCount } })) } satisfies ShareGuestView };
    if (rest === '/participants' && method === 'POST') {
      // No number: the author sees a reviewer when they first send.
      const participantToken = secret(), participant: Participant = { participantId: id('prt_'), tokenHash: hash(participantToken), displayName: String(json().displayName).slice(0, 80), email: null, seq: null };
      share.participants.push(participant);
      return { status: 201, body: { participantId: participant.participantId, participantToken, displayName: participant.displayName } };
    }
    const participant = share.participants.find(p => p.tokenHash === hash(String(headers['x-participant-token'] || '')));
    if (!participant) return this.error(404, 'not_found');
    const own = share.comments.filter(c => c.participantId === participant.participantId);
    if (rest === '/participants/me' && method === 'PATCH') {
      const displayName = String(json().displayName).slice(0, 80);
      if (displayName !== participant.displayName) {
        participant.displayName = displayName;
        if (participant.seq !== null) participant.seq = this.take(share);
      }
      return { status: 200, body: { participantId: participant.participantId, displayName } };
    }
    if (rest === '/comments' && method === 'GET') return { status: 200, body: {
      participant: { participantId: participant.participantId, displayName: participant.displayName },
      comments: own.filter(c => !c.deleted).map(c => this.guest(c)), unsentDeletions: own.filter(c => c.deleted && this.unsent(c)).length, next: null,
    } satisfies ShareGuestCommentsResponse };
    if (rest === '/send' && method === 'POST') {
      // Everything the author does not have, at once and under one time, in the order of the paper.
      const waiting = own.filter(c => this.unsent(c)).sort((a, b) => a.version - b.version || a.page - b.page || (a.commentId < b.commentId ? -1 : 1));
      if (!waiting.length) return { status: 200, body: { sentAt: null, changes: 0 } satisfies ShareSendResponse };
      const sentAt = new Date(this.now()).toISOString();
      if (participant.seq === null) participant.seq = this.take(share);
      for (const comment of waiting) Object.assign(comment, { seq: this.take(share), sentBody: comment.body, sentDeleted: comment.deleted, sentAt, ...(comment.deleted ? { quote: '' } : {}) });
      return { status: 200, body: { sentAt, changes: waiting.length } satisfies ShareSendResponse };
    }
    const match = /^\/comments\/([^/]+)$/.exec(rest);
    if (!match) return this.error(404, 'not_found');
    const clientId = decodeURIComponent(match[1]);
    const existing = own.find(c => c.clientId === clientId);
    const now = new Date(this.now()).toISOString();
    // Saving, changing and deleting are the reviewer's own: none of them records anything for the author.
    if (method === 'DELETE') {
      if (!existing) return this.error(404, 'not_found');
      // A comment the author never had loses its words at once; one the author has keeps what was sent until the deletion is.
      if (!existing.deleted) Object.assign(existing, { body: '', ...(existing.seq === null ? { quote: '' } : {}), deleted: true, updatedAt: now });
      return { status: 204 };
    }
    if (method !== 'PUT') return this.error(404, 'not_found');
    const body = json();
    if (existing) {
      // A deletion the author does not have can be taken back: to them the comment was never gone, so it comes back
      // as the same comment. One the author never had, or whose deletion was sent, is gone for good.
      if (existing.deleted && (existing.seq === null || existing.sentDeleted)) return this.error(409, 'deleted');
      // Only the text changes: the mark, its version and its placements are set once.
      if (existing.deleted || existing.body !== String(body.body ?? '')) Object.assign(existing, { body: String(body.body ?? ''), deleted: false, updatedAt: now });
      return { status: 200, body: this.guest(existing) };
    }
    // On the version the reviewer has open, which need not be the latest.
    const on = share.versions.find(version => version.version === body.version);
    if (!on || !Number.isInteger(body.page) || body.page < 0 || body.page >= on.pdf.pageCount) return this.error(400, 'invalid_request');
    const comment: Comment = { commentId: id('cmt_'), clientId, participantId: participant.participantId, version: on.version, kind: (body.kind ?? null) as ShareCommentKind,
      page: body.page, rect: body.rect as ShareRect, rects: (body.rects ?? []) as ShareRect[], quote: String(body.quote ?? ''), body: String(body.body ?? ''),
      createdAt: now, updatedAt: now, deleted: false, seq: null, sentBody: null, sentDeleted: false, sentAt: null, placements: [] };
    share.comments.push(comment);
    return { status: 201, body: this.guest(comment) };
  }

  /** The link token of a share, from its link URL. */
  static token(linkUrl: string) { return new URL(linkUrl).hash.slice(1); }
}

type Mark = { page: number; rect: ShareRect; rects?: ShareRect[]; body: string; quote?: string; kind?: ShareCommentKind; version?: number };

/** A reviewer's browser, talking to the guest API as the viewer would. The author has nothing of their work until they send. */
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
  /** Writes a comment on `version`, or on the latest version, which is the one the link opens on. Not sent yet. */
  async comment(input: Mark) {
    const clientId = randomUUID();
    const version = input.version ?? ((await this.call('GET', '/share')).body as ShareGuestView | null)?.versions?.at(-1)?.version;
    const mark = { kind: input.kind ?? null, page: input.page, rect: input.rect, rects: input.rects ?? [input.rect], quote: input.quote ?? '', version };
    this.marks.set(clientId, mark);
    return { clientId, ...await this.call('PUT', `/comments/${clientId}`, { ...mark, body: input.body }) };
  }
  private marks = new Map<string, object>();
  /** Saves new text for a comment, as the viewer does: the mark again, with the text. */
  edit(clientId: string, body: string) { return this.call('PUT', `/comments/${clientId}`, { ...this.marks.get(clientId), body }); }
  remove(clientId: string) { return this.call('DELETE', `/comments/${clientId}`); }
  /** Delivers to the author what the reviewer wrote, changed and deleted since the last send. */
  async send() { return (await this.call('POST', '/send')).body as ShareSendResponse; }
  /** Writes comments and sends them at once. */
  async say(...inputs: Mark[]) {
    const made = [];
    for (const input of inputs) made.push(await this.comment(input));
    await this.send();
    return made;
  }
  /** The reviewer's own comments as their viewer lists them, with where each sits in other versions. */
  async comments() { return ((await this.call('GET', '/comments')).body as ShareGuestCommentsResponse).comments; }
}
