// The author side of share links (docs/share-links.md, "Author side").
//
// Publishing pins the build the author sees, then walks one stored row per
// upload through staged → reserved → ready, so a crash resumes with the same
// upload_id. Syncing pulls the share's change window page by page: places are
// located outside any transaction, then one synchronous transaction re-reads
// the live notes, applies the page and advances the cursor, which makes a
// replayed page a no-op.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { SHARE_LIMITS, type ShareAuthorView, type ShareChangesResponse, type ShareCommentState, type ShareRect } from '../../share-contract.ts';
import type { Annotation, PaperShare, PaperShares, ShareDeferredNote } from '../../shared.ts';
import type { Manuscripts } from '../manuscript.ts';
import type { Store } from '../store.ts';
import { ShareApiError, ShareClient, shareOrigin } from './client.ts';
import type { BuildPins } from './pins.ts';

interface ShareRow {
  share_id: string; project_id: string; document: string; title: string; link_url: string; direct_link_url: string;
  author_key: string; share_origin: string; account_user_id: string | null; status: string; accepting_comments: number;
  expires_at: string; created_at: string; cursor: number; last_synced_at: number | null; last_error: string | null;
  ended_at: number | null; final_synced_at: number | null; view: string | null;
}
interface SnapshotRow {
  share_id: string; upload_id: string; snapshot_id: string | null; version: number | null; build_key: string; document: string;
  pin_dir: string; sha256: string; byte_size: number; page_count: number; state: 'staged' | 'reserved' | 'ready'; created_at: number;
}
interface CommentRow {
  share_id: string; comment_id: string; annotation_id: string | null; seen_revision: number; applied_revision: number;
  applied_body: string; state: 'applied' | 'deferred' | 'tombstone'; pending_body: string | null;
}

/** Relay credentials for creating a share: a Connect token, or the development bearer. */
export interface RelayCredentials { relayUrl: string; bearer: string; userId: string | null; development: boolean }

export interface ShareServiceOptions {
  store: Store;
  manuscripts: Manuscripts;
  pins: BuildPins;
  client?: ShareClient;
  /** A note being sent to a task right now, which a reviewer edit must not change. */
  sending?: (annotationId: string) => boolean;
  now?: () => number;
  /** Changes per pull request; the service allows up to 500. */
  pageSize?: number;
}

const DAY = 86_400_000;
const fail = (message: string, statusCode: number) => Object.assign(new Error(message), { statusCode });
const normalizeName = (value: unknown) => String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, SHARE_LIMITS.displayNameChars) || 'Reviewer';
const validRect = (rect: unknown): rect is ShareRect => Array.isArray(rect) && rect.length === 4 && rect.every(value => typeof value === 'number' && Number.isFinite(value))
  && 0 <= rect[0] && rect[0] <= rect[2] && rect[2] <= 1 && 0 <= rect[1] && rect[1] <= rect[3] && rect[3] <= 1;

export class ShareService {
  private client: ShareClient;
  private queues = new Map<string, Promise<unknown>>();
  private now: () => number;

  constructor(private options: ShareServiceOptions) {
    this.client = options.client ?? new ShareClient();
    this.now = options.now ?? Date.now;
  }

  private get db() { return this.options.store.db; }

  // One operation per share at a time: publishing, syncing and settings.
  private serial<T>(shareId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(shareId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    this.queues.set(shareId, next);
    void next.catch(() => undefined).then(() => { if (this.queues.get(shareId) === next) this.queues.delete(shareId); });
    return next;
  }

  private share(projectId: string, shareId: string): ShareRow {
    const row = this.db.prepare('SELECT * FROM shares WHERE share_id=? AND project_id=?').get(shareId, projectId) as ShareRow | undefined;
    if (!row) throw fail('This share link was not found.', 404);
    return row;
  }
  private snapshots(shareId: string) {
    return this.db.prepare('SELECT * FROM share_snapshots WHERE share_id=? ORDER BY created_at, rowid').all(shareId) as unknown as SnapshotRow[];
  }
  private latestReady(shareId: string) {
    return this.snapshots(shareId).filter(row => row.state === 'ready').sort((a, b) => (b.version ?? 0) - (a.version ?? 0))[0];
  }
  private setError(shareId: string, error: unknown) {
    this.db.prepare('UPDATE shares SET last_error=? WHERE share_id=?').run(error ? String((error as Error).message || error).slice(0, 300) : null, shareId);
  }

  private ended(row: ShareRow) { return row.status !== 'active' || Date.parse(row.expires_at) <= this.now(); }
  private status(row: ShareRow): PaperShare['status'] {
    if (row.status === 'revoked') return 'revoked';
    return row.status === 'expired' || Date.parse(row.expires_at) <= this.now() ? 'expired' : 'active';
  }
  // The service keeps an ended share for 30 days, so the last pull can still run.
  private purgeAt(row: ShareRow) {
    if (!this.ended(row)) return Infinity;
    const end = row.status === 'revoked' && row.ended_at ? row.ended_at : Math.min(Date.parse(row.expires_at), row.ended_at ?? Infinity);
    return end + SHARE_LIMITS.retentionDays * DAY;
  }

  // ---- Listing ---------------------------------------------------------

  list(projectId: string, extra: { available: boolean; development: boolean }): PaperShares {
    this.sweep(projectId);
    const rows = this.db.prepare('SELECT * FROM shares WHERE project_id=? ORDER BY created_at DESC').all(projectId) as unknown as ShareRow[];
    const shares = rows.map(row => this.summary(row));
    return { shares, ...extra, deferred: this.deferred(projectId) };
  }

  private summary(row: ShareRow): PaperShare {
    const view = row.view ? JSON.parse(row.view) as ShareAuthorView : null;
    const snapshots = this.snapshots(row.share_id), latest = this.latestReady(row.share_id);
    const reviewers = (view?.participants ?? []).map(({ participantId, displayName, commentCount }) => ({ participantId, displayName, commentCount }));
    return {
      shareId: row.share_id, document: row.document, title: row.title, status: this.status(row),
      acceptingComments: Boolean(row.accepting_comments) && !this.ended(row),
      linkUrl: row.link_url, directLinkUrl: row.direct_link_url, expiresAt: row.expires_at, createdAt: row.created_at,
      pullable: !row.final_synced_at, lastSyncedAt: row.last_synced_at, lastError: row.last_error,
      latest: latest ? { version: latest.version ?? 0, buildKey: latest.build_key, publishedAt: latest.created_at } : null,
      publishing: snapshots.some(snapshot => snapshot.state !== 'ready'),
      reviewers, commentCount: reviewers.reduce((sum, reviewer) => sum + reviewer.commentCount, 0),
    };
  }

  private deferred(projectId: string): ShareDeferredNote[] {
    const rows = this.db.prepare(`SELECT c.* FROM share_comment_notes c JOIN shares s ON s.share_id=c.share_id
      WHERE s.project_id=? AND c.annotation_id IS NOT NULL AND c.seen_revision > c.applied_revision AND c.state IN ('deferred','tombstone')`).all(projectId) as unknown as CommentRow[];
    return rows.flatMap(row => {
      const note = this.options.store.findAnnotation(projectId, row.annotation_id!);
      if (!note || note.deletedAt !== undefined) return [];
      return [{ annotationId: note.id, shareId: row.share_id, body: row.state === 'tombstone' ? null : row.pending_body ?? '' }];
    });
  }

  // ---- Creating and publishing -------------------------------------------

  /** The build the author sees, compiled and ready, as a PDF of this paper. */
  private ready(projectId: string, document: unknown, buildKey: unknown) {
    if (typeof document !== 'string' || !document || typeof buildKey !== 'string' || !buildKey) throw fail('Choose the PDF to share.', 400);
    const build = this.options.manuscripts.cachedBuild(projectId, document);
    if (!build || build.status !== 'ready' || build.key !== buildKey || (build.document && build.document !== document))
      throw fail('Wait for the PDF to finish compiling, then share it.', 409);
    if (!build.pdf || !/\.pdf$/i.test(build.pdf)) throw fail('Only compiled PDFs can be shared for review.', 400);
    return { document, buildKey };
  }

  async create(projectId: string, input: { document: unknown; buildKey: unknown; title: unknown; expiresInDays: unknown; authorName?: unknown }, credentials: RelayCredentials): Promise<PaperShare> {
    const { document, buildKey } = this.ready(projectId, input.document, input.buildKey);
    const title = String(input.title ?? '').replace(/\s+/g, ' ').trim().slice(0, SHARE_LIMITS.titleChars);
    if (!title) throw fail('Give the shared PDF a title.', 400);
    const { min, max, default: fallback } = SHARE_LIMITS.expiresInDays;
    const days = input.expiresInDays === undefined ? fallback : Number(input.expiresInDays);
    if (!Number.isInteger(days) || days < min || days > max) throw fail(`Links can last ${min} to ${max} days.`, 400);
    const authorName = typeof input.authorName === 'string' && input.authorName.trim() ? normalizeName(input.authorName).slice(0, SHARE_LIMITS.authorNameChars) : undefined;
    // Pin before asking Relay, so a build that cannot be kept creates no link.
    await this.pin(projectId, document, buildKey);
    const created = await this.client.create(credentials.relayUrl, credentials.bearer, { title, ...(authorName ? { authorName } : {}), expiresInDays: days });
    const origin = shareOrigin(created.shareOrigin, credentials.development);
    if (typeof created.shareId !== 'string' || !/^shr_[A-Za-z0-9]+$/.test(created.shareId) || typeof created.authorKey !== 'string' || !created.authorKey)
      throw new ShareApiError('The share service answered with an unexpected share.', 502);
    this.db.prepare(`INSERT INTO shares(share_id, project_id, document, title, link_url, direct_link_url, author_key, share_origin, account_user_id, status, accepting_comments, expires_at, created_at)
      VALUES(?,?,?,?,?,?,?,?,?,'active',1,?,?)`).run(created.shareId, projectId, document, title, String(created.linkUrl), String(created.directLinkUrl), created.authorKey,
      origin, credentials.userId, String(created.expiresAt), new Date(this.now()).toISOString());
    await this.publish(projectId, created.shareId, { document, buildKey }).catch(error => this.setError(created.shareId, error));
    return this.summary(this.share(projectId, created.shareId));
  }

  private async pin(projectId: string, document: string, buildKey: string) {
    const source = this.options.manuscripts.pinSource(projectId, buildKey);
    if (!source) throw fail('The PDF to share is no longer available. Recompile and try again.', 409);
    return this.options.pins.pin(projectId, { ...source, document: source.document ?? document });
  }

  publish(projectId: string, shareId: string, input: { document: unknown; buildKey: unknown }): Promise<PaperShare> {
    const { document, buildKey } = this.ready(projectId, input.document, input.buildKey);
    const share = this.share(projectId, shareId);
    if (share.document !== document) throw fail('This link shares another document of the paper.', 400);
    return this.serial(shareId, async () => {
      const row = this.share(projectId, shareId);
      if (this.ended(row)) throw fail('Sharing has ended for this link. Create a new link to share this PDF.', 410);
      // An upload a crash interrupted finishes first, with its own upload_id.
      for (const pending of this.snapshots(shareId).filter(snapshot => snapshot.state !== 'ready')) await this.finish(row, pending);
      const pin = await this.pin(projectId, document, buildKey);
      const bytes = await fs.promises.readFile(pin.pdf);
      if (bytes.byteLength > SHARE_LIMITS.pdfBytes) throw fail('This PDF is too large to share (the limit is 95 MB).', 413);
      if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') throw fail('Only compiled PDFs can be shared for review.', 400);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      // The same PDF as the latest version publishes nothing.
      if (this.latestReady(shareId)?.sha256 === sha256) { this.setError(shareId, null); return this.summary(this.share(projectId, shareId)); }
      const pageCount = await this.options.manuscripts.pageCount(projectId, buildKey);
      if (!pageCount) throw fail('This PDF has no pages to share.', 400);
      const staged: SnapshotRow = { share_id: shareId, upload_id: randomUUID(), snapshot_id: null, version: null, build_key: buildKey, document,
        pin_dir: pin.pdf, sha256, byte_size: bytes.byteLength, page_count: pageCount, state: 'staged', created_at: this.now() };
      this.db.prepare(`INSERT INTO share_snapshots(share_id, upload_id, snapshot_id, version, build_key, document, pin_dir, sha256, byte_size, page_count, state, created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(staged.share_id, staged.upload_id, null, null, staged.build_key, staged.document, staged.pin_dir, staged.sha256, staged.byte_size, staged.page_count, staged.state, staged.created_at);
      await this.finish(row, staged);
      this.setError(shareId, null);
      return this.summary(this.share(projectId, shareId));
    }).catch(error => { this.recordEnd(shareId, error); throw error; });
  }

  // Each step is stored before the next, so a retry continues where it stopped.
  private async finish(share: ShareRow, row: SnapshotRow) {
    let current = { ...row };
    if (current.state === 'staged') {
      const reserved = await this.client.reserve(share.share_origin, share.share_id, share.author_key,
        { uploadId: current.upload_id, byteSize: current.byte_size, sha256: current.sha256, pageCount: current.page_count });
      if (reserved.status === 'failed') {
        // The service gave up on an upload left pending for a day.
        this.db.prepare('DELETE FROM share_snapshots WHERE upload_id=?').run(current.upload_id);
        throw fail('The upload took too long and was discarded. Publish again.', 409);
      }
      current = { ...current, snapshot_id: reserved.snapshotId, version: reserved.version, state: reserved.status === 'ready' ? 'ready' : 'reserved' };
      this.db.prepare('UPDATE share_snapshots SET snapshot_id=?, version=?, state=? WHERE upload_id=?').run(current.snapshot_id, current.version, current.state, current.upload_id);
    }
    if (current.state === 'reserved') {
      const pdf = await fs.promises.readFile(current.pin_dir).catch(() => null);
      if (!pdf || createHash('sha256').update(pdf).digest('hex') !== current.sha256) {
        this.db.prepare('DELETE FROM share_snapshots WHERE upload_id=?').run(current.upload_id);
        throw fail('The PDF of this version is no longer available. Publish again.', 409);
      }
      const uploaded = await this.client.upload(share.share_origin, share.share_id, share.author_key, current.snapshot_id!, pdf);
      this.db.prepare("UPDATE share_snapshots SET state='ready', version=? WHERE upload_id=?").run(uploaded.version ?? current.version, current.upload_id);
    }
  }

  // A revoked or expired share answers 410; it ends locally too.
  private recordEnd(shareId: string, error: unknown) {
    const code = (error as ShareApiError)?.code;
    if (code === 'revoked' || code === 'expired') this.db.prepare("UPDATE shares SET status=?, accepting_comments=0, ended_at=COALESCE(ended_at, ?) WHERE share_id=?").run(code, this.now(), shareId);
  }

  // ---- Syncing ----------------------------------------------------------

  async sync(projectId: string, shareId: string): Promise<PaperShare> {
    this.share(projectId, shareId);
    return (await this.serial(shareId, () => this.pull(projectId, shareId))).share;
  }

  /** Pulls every share of the paper that still pulls; `changes` counts what arrived. */
  async syncAll(projectId: string) {
    const results = await Promise.allSettled(this.pullable(projectId).map(shareId => this.serial(shareId, () => this.pull(projectId, shareId))));
    let synced = 0, failed = 0, changes = 0;
    for (const result of results) {
      if (result.status === 'fulfilled') { synced++; changes += result.value.received; } else failed++;
    }
    return { synced, failed, changes, deferred: this.deferred(projectId).length };
  }

  private async pull(projectId: string, shareId: string): Promise<{ share: PaperShare; received: number }> {
    let row = this.share(projectId, shareId), received = 0;
    if (row.final_synced_at) return { share: this.summary(row), received };
    try {
      for (let page = 0; page < 10_000; page++) {
        const changes = await this.client.changes(row.share_origin, shareId, row.author_key, row.cursor, this.options.pageSize ?? SHARE_LIMITS.pageSize);
        await this.apply(projectId, row, changes);
        received += changes.changes?.length ?? 0;
        row = this.share(projectId, shareId);
        if (!changes.more || !changes.changes.length) break;
      }
      const view = await this.client.view(row.share_origin, shareId, row.author_key);
      const ended = view.status !== 'active';
      this.db.prepare(`UPDATE shares SET view=?, title=?, status=?, accepting_comments=?, expires_at=?, last_synced_at=?, last_error=NULL,
        ended_at=CASE WHEN ? THEN COALESCE(ended_at, ?) ELSE ended_at END, final_synced_at=CASE WHEN ? THEN ? ELSE NULL END WHERE share_id=?`)
        .run(JSON.stringify(view), view.title, view.status, view.acceptingComments ? 1 : 0, view.expiresAt, this.now(), ended ? 1 : 0, this.now(), ended ? 1 : 0, this.now(), shareId);
    } catch (error) {
      // A share the service already purged has nothing more to pull.
      if ((error as ShareApiError)?.code === 'not_found' && this.ended(row)) this.db.prepare('UPDATE shares SET final_synced_at=? WHERE share_id=?').run(this.now(), shareId);
      this.setError(shareId, error);
      throw error;
    }
    return { share: this.summary(this.share(projectId, shareId)), received };
  }

  private async apply(projectId: string, share: ShareRow, page: ShareChangesResponse) {
    const store = this.options.store, shareId = share.share_id;
    const names = new Map<string, string>();
    try { for (const reviewer of (share.view ? JSON.parse(share.view) as ShareAuthorView : null)?.participants ?? []) names.set(reviewer.participantId, normalizeName(reviewer.displayName)); } catch { /* Names arrive with the page. */ }
    for (const reviewer of page.participants ?? []) names.set(reviewer.participantId, normalizeName(reviewer.displayName));
    const snapshots = new Map(this.snapshots(shareId).filter(row => row.snapshot_id).map(row => [row.snapshot_id!, row]));
    const known = (commentId: string) => this.db.prepare('SELECT * FROM share_comment_notes WHERE share_id=? AND comment_id=?').get(shareId, commentId) as CommentRow | undefined;

    // 1. Outside any transaction: where each new comment is in the source.
    const placed = new Map<string, { quote: string; source: Annotation['source'] } | null>();
    for (const change of page.changes ?? []) {
      if (change.type !== 'comment' || change.comment.deletedAt || known(change.comment.commentId) || placed.has(change.comment.commentId)) continue;
      const comment = change.comment, snapshot = snapshots.get(comment.snapshotId);
      // Text marks carry a box per line; a region or a point has only `rect`.
      const rects = Array.isArray(comment.rects) ? comment.rects : [];
      if (!snapshot || !Number.isInteger(comment.page) || comment.page < 0 || comment.page >= snapshot.page_count || !validRect(comment.rect)
        || rects.length > SHARE_LIMITS.rectsPerComment || !rects.every(validRect)) { placed.set(comment.commentId, null); continue; }
      try {
        // The reviewer's quote is only what their viewer read; the PDF says what is there.
        const located = await this.options.manuscripts.locate(projectId, snapshot.build_key, comment.page, comment.rect, rects, '', undefined, { point: comment.kind === 'point' });
        placed.set(comment.commentId, { quote: located.quote || '', source: located.source ?? null });
      } catch {
        // A note without its source lines still carries the comment, as PDF import does.
        placed.set(comment.commentId, { quote: '', source: null });
      }
    }

    // 2. One synchronous transaction over the live rows.
    store.transaction(() => {
      // A share removed meanwhile takes nothing; a replayed page re-applies to no effect.
      if (!this.db.prepare('SELECT 1 FROM shares WHERE share_id=?').get(shareId)) return;
      for (const change of page.changes ?? []) {
        if (change.type === 'participant') {
          const name = normalizeName(change.participant.displayName), authorId = `share:${shareId}:${change.participant.participantId}`;
          names.set(change.participant.participantId, name);
          for (const note of store.annotations(projectId, true)) {
            if (note.share?.shareId === shareId && note.share.participantId === change.participant.participantId && !note.taskId && note.author?.id === authorId && note.author.name !== name)
              store.saveAnnotation({ ...note, author: { ...note.author, name } });
          }
          continue;
        }
        this.applyComment(projectId, share, change.comment, names, snapshots, placed);
      }
      this.db.prepare('UPDATE shares SET cursor=MAX(cursor, ?) WHERE share_id=?').run(page.cursor, shareId);
    });
  }

  // A note is untouched when it is as the last applied revision left it:
  // its comment unchanged, not deleted and not sent in a task.
  private untouched(note: Annotation | undefined, row: CommentRow): note is Annotation {
    return Boolean(note && note.deletedAt === undefined && !note.taskId && !this.options.sending?.(note.id) && note.comment === row.applied_body);
  }

  private applyComment(projectId: string, share: ShareRow, comment: ShareCommentState, names: Map<string, string>, snapshots: Map<string, SnapshotRow>, placed: Map<string, { quote: string; source: Annotation['source'] } | null>) {
    const store = this.options.store, shareId = share.share_id;
    const row = this.db.prepare('SELECT * FROM share_comment_notes WHERE share_id=? AND comment_id=?').get(shareId, comment.commentId) as CommentRow | undefined;
    const body = String(comment.body ?? '').slice(0, SHARE_LIMITS.bodyChars), revision = Number(comment.revision) || 0;
    const record = (next: Omit<CommentRow, 'share_id' | 'comment_id'>) => this.db.prepare(`INSERT INTO share_comment_notes(share_id, comment_id, annotation_id, seen_revision, applied_revision, applied_body, state, pending_body)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(share_id, comment_id) DO UPDATE SET annotation_id=excluded.annotation_id, seen_revision=excluded.seen_revision,
      applied_revision=excluded.applied_revision, applied_body=excluded.applied_body, state=excluded.state, pending_body=excluded.pending_body`)
      .run(shareId, comment.commentId, next.annotation_id, next.seen_revision, next.applied_revision, next.applied_body, next.state, next.pending_body);
    if (!row) {
      const place = placed.get(comment.commentId), snapshot = snapshots.get(comment.snapshotId);
      // First seen already deleted, or on a page that cannot exist: nothing to show.
      if (comment.deletedAt || !place || !snapshot) {
        record({ annotation_id: null, seen_revision: revision, applied_revision: revision, applied_body: '', state: 'tombstone', pending_body: null });
        return;
      }
      const rects = Array.isArray(comment.rects) && comment.rects.length ? comment.rects : undefined;
      const created = Date.parse(comment.createdAt);
      const note = store.saveAnnotation({
        id: randomUUID(), projectId, document: snapshot.document, key: snapshot.build_key, page: comment.page, rect: comment.rect,
        ...(rects ? { rects } : {}), ...(comment.kind === 'delete' || comment.kind === 'point' ? { kind: comment.kind } : {}),
        comment: body, quote: place.quote, source: place.source, createdAt: Number.isFinite(created) ? created : this.now(),
        author: { id: `share:${shareId}:${comment.participantId}`, name: names.get(comment.participantId) ?? 'Reviewer', kind: 'guest' },
        share: { shareId, commentId: comment.commentId, participantId: comment.participantId, revision },
      });
      record({ annotation_id: note.id, seen_revision: revision, applied_revision: revision, applied_body: body, state: 'applied', pending_body: null });
      return;
    }
    // A replayed or older revision, or a comment already deleted, changes nothing.
    if (revision <= row.seen_revision || row.state === 'tombstone') return;
    const note = row.annotation_id ? store.findAnnotation(projectId, row.annotation_id) : undefined;
    const untouched = this.untouched(note, row);
    if (comment.deletedAt) {
      if (untouched) {
        const { deletedBatch: _batch, ...active } = note;
        store.saveAnnotation({ ...active, deletedAt: this.now() });
      }
      record({ ...row, seen_revision: revision, applied_revision: untouched ? revision : row.applied_revision, state: 'tombstone', pending_body: null });
      return;
    }
    if (untouched) {
      const { resolution: _resolution, ...rest } = note;
      store.saveAnnotation({ ...rest, comment: body, share: { ...note.share!, revision } });
      record({ ...row, seen_revision: revision, applied_revision: revision, applied_body: body, state: 'applied', pending_body: null });
    } else {
      record({ ...row, seen_revision: revision, state: 'deferred', pending_body: body });
    }
  }

  /** The author takes the reviewer's edit or deletion, or keeps the note as it is. */
  resolveDeferred(projectId: string, annotationId: string, action: unknown) {
    if (action !== 'apply' && action !== 'keep') throw fail('Choose whether to use the reviewer\'s change.', 400);
    const store = this.options.store;
    store.transaction(() => {
      const row = this.db.prepare(`SELECT c.* FROM share_comment_notes c JOIN shares s ON s.share_id=c.share_id WHERE s.project_id=? AND c.annotation_id=?`).get(projectId, annotationId) as CommentRow | undefined;
      const note = store.findAnnotation(projectId, annotationId);
      if (!row || !note || row.seen_revision <= row.applied_revision) throw fail('This reviewer change was already handled.', 409);
      if (note.taskId || this.options.sending?.(note.id)) throw fail('This note has already been sent.', 409);
      if (action === 'apply' && row.state === 'tombstone') {
        const { deletedBatch: _batch, ...active } = note;
        store.saveAnnotation({ ...active, deletedAt: this.now() });
      } else if (action === 'apply') {
        const { resolution: _resolution, ...rest } = note;
        store.saveAnnotation({ ...rest, comment: row.pending_body ?? note.comment, ...(note.share ? { share: { ...note.share, revision: row.seen_revision } } : {}) });
        this.db.prepare("UPDATE share_comment_notes SET applied_body=?, applied_revision=seen_revision, state='applied', pending_body=NULL WHERE share_id=? AND comment_id=?").run(row.pending_body ?? note.comment, row.share_id, row.comment_id);
        return;
      }
      // Kept: acknowledged, and the note stays the author's, so a later edit is offered again.
      this.db.prepare(`UPDATE share_comment_notes SET applied_revision=seen_revision, state=CASE WHEN state='tombstone' THEN 'tombstone' ELSE 'applied' END, pending_body=NULL WHERE share_id=? AND comment_id=?`).run(row.share_id, row.comment_id);
    });
  }

  // ---- Settings -----------------------------------------------------------

  patch(projectId: string, shareId: string, body: { acceptingComments?: unknown; expiresAt?: unknown; title?: unknown }) {
    const patch: { acceptingComments?: boolean; expiresAt?: string; title?: string } = {};
    if (body.acceptingComments !== undefined) {
      if (typeof body.acceptingComments !== 'boolean') throw fail('Invalid setting.', 400);
      patch.acceptingComments = body.acceptingComments;
    }
    if (body.title !== undefined) {
      const title = String(body.title).replace(/\s+/g, ' ').trim().slice(0, SHARE_LIMITS.titleChars);
      if (!title) throw fail('Give the shared PDF a title.', 400);
      patch.title = title;
    }
    if (body.expiresAt !== undefined) {
      const at = Date.parse(String(body.expiresAt));
      if (!Number.isFinite(at) || at <= this.now() || at > this.now() + SHARE_LIMITS.expiresInDays.max * DAY) throw fail(`Links can last up to ${SHARE_LIMITS.expiresInDays.max} days.`, 400);
      patch.expiresAt = new Date(at).toISOString();
    }
    this.share(projectId, shareId);
    return this.serial(shareId, async () => {
      const row = this.share(projectId, shareId);
      if (this.ended(row)) throw fail('Sharing has ended for this link.', 410);
      const view = await this.client.patch(row.share_origin, shareId, row.author_key, patch).catch(error => { this.recordEnd(shareId, error); throw error; });
      this.db.prepare('UPDATE shares SET view=?, title=?, accepting_comments=?, expires_at=?, last_error=NULL WHERE share_id=?')
        .run(JSON.stringify(view), view.title, view.acceptingComments ? 1 : 0, view.expiresAt, shareId);
      return this.summary(this.share(projectId, shareId));
    });
  }

  rotate(projectId: string, shareId: string) {
    this.share(projectId, shareId);
    return this.serial(shareId, async () => {
      const row = this.share(projectId, shareId);
      if (this.ended(row)) throw fail('Sharing has ended for this link.', 410);
      const next = await this.client.rotate(row.share_origin, shareId, row.author_key).catch(error => { this.recordEnd(shareId, error); throw error; });
      this.db.prepare('UPDATE shares SET link_url=?, direct_link_url=?, last_error=NULL WHERE share_id=?').run(String(next.linkUrl), String(next.directLinkUrl), shareId);
      return this.summary(this.share(projectId, shareId));
    });
  }

  /** Stops sharing, then pulls once more: comments made before the end still arrive. */
  revoke(projectId: string, shareId: string) {
    this.share(projectId, shareId);
    return this.serial(shareId, async () => {
      const row = this.share(projectId, shareId);
      if (row.status === 'active') {
        await this.client.revoke(row.share_origin, shareId, row.author_key).catch(error => {
          if ((error as ShareApiError)?.code !== 'revoked' && (error as ShareApiError)?.code !== 'expired') throw error;
        });
        this.db.prepare("UPDATE shares SET status='revoked', accepting_comments=0, ended_at=COALESCE(ended_at, ?) WHERE share_id=?").run(this.now(), shareId);
      }
      await this.pull(projectId, shareId).catch(() => undefined);
      return this.summary(this.share(projectId, shareId));
    });
  }

  // ---- Upkeep -------------------------------------------------------------

  /** Finishes uploads a crash interrupted and forgets shares the service purged. */
  async resume() {
    const pending = this.db.prepare(`SELECT DISTINCT s.project_id, s.share_id FROM share_snapshots n JOIN shares s ON s.share_id=n.share_id WHERE n.state!='ready'`).all() as { project_id: string; share_id: string }[];
    for (const { project_id: projectId, share_id: shareId } of pending) {
      await this.serial(shareId, async () => {
        const row = this.share(projectId, shareId);
        if (this.ended(row)) return;
        for (const snapshot of this.snapshots(shareId).filter(item => item.state !== 'ready')) await this.finish(row, snapshot);
        this.setError(shareId, null);
      }).catch(error => { this.recordEnd(shareId, error); this.setError(shareId, error); });
    }
    const projects = this.db.prepare('SELECT DISTINCT project_id FROM shares').all() as { project_id: string }[];
    for (const { project_id } of projects) this.sweep(project_id);
    for (const pin of this.options.pins.list()) if (!projects.some(row => row.project_id === pin.projectId)) await this.releasePins(pin.projectId);
  }

  // After the service's retention, the share's secrets and rows go, and pins
  // no share or note still needs are released.
  private sweep(projectId: string) {
    const rows = this.db.prepare('SELECT * FROM shares WHERE project_id=?').all(projectId) as unknown as ShareRow[];
    const gone = rows.filter(row => this.purgeAt(row) <= this.now() && !this.queues.has(row.share_id));
    if (!gone.length) return;
    this.options.store.transaction(() => {
      for (const row of gone) for (const table of ['share_comment_notes', 'share_snapshots', 'shares']) this.db.prepare(`DELETE FROM ${table} WHERE share_id=?`).run(row.share_id);
    });
    void this.releasePins(projectId).catch(() => undefined);
  }

  async releasePins(projectId: string) {
    const keep = new Set((this.db.prepare('SELECT n.build_key FROM share_snapshots n JOIN shares s ON s.share_id=n.share_id WHERE s.project_id=?').all(projectId) as { build_key: string }[]).map(row => row.build_key));
    // A note still placed on a pinned build keeps that build.
    for (const note of this.options.store.annotations(projectId)) keep.add(note.key);
    await this.options.pins.release(projectId, keep);
  }

  /** Shares that still pull comments, for the workspace's periodic sync. */
  pullable(projectId: string) {
    return (this.db.prepare('SELECT share_id FROM shares WHERE project_id=? AND final_synced_at IS NULL').all(projectId) as { share_id: string }[]).map(row => row.share_id);
  }
}
