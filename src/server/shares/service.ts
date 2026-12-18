// The author side of share links (docs/share-links.md, "Author side").
//
// Publishing pins the build the author sees and reads what its upload needs,
// then stores one row per upload and walks it through staged → reserved →
// ready, so a crash resumes with the same upload_id from the same pinned PDF.
// Syncing first asks whether the share has ended, then pulls its change window
// page by page: places are located outside any transaction, then one
// synchronous transaction re-reads the live notes, applies the page and
// advances the cursor, which makes a replayed page a no-op.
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
  ended_at: number | null; final_synced_at: number | null; view: string | null; publish_error: string | null;
}
interface SnapshotRow {
  share_id: string; upload_id: string; snapshot_id: string | null; version: number | null; build_key: string; document: string;
  pin_dir: string; sha256: string; byte_size: number; page_count: number; state: 'staged' | 'reserved' | 'ready'; created_at: number;
}
interface CommentRow {
  share_id: string; comment_id: string; annotation_id: string | null; seen_revision: number; applied_revision: number;
  applied_body: string; state: 'applied' | 'deferred' | 'tombstone'; pending_body: string | null; applied_fingerprint: string | null;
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

const DAY = 86_400_000, HOUR = 3_600_000;
const fail = (message: string, statusCode: number, code?: string) => Object.assign(new Error(message), { statusCode, ...(code ? { code } : {}) });
const errorText = (error: unknown) => String((error as Error)?.message || error).slice(0, 300);
const normalizeName = (value: unknown) => String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, SHARE_LIMITS.displayNameChars) || 'Reviewer';
const validRect = (rect: unknown): rect is ShareRect => Array.isArray(rect) && rect.length === 4 && rect.every(value => typeof value === 'number' && Number.isFinite(value))
  && 0 <= rect[0] && rect[0] <= rect[2] && rect[2] <= 1 && 0 <= rect[1] && rect[1] <= rect[3] && rect[3] <= 1;

/**
 * What the author can change on a note, apart from where re-anchoring puts it:
 * a reviewer's edit or deletion applies only while this is as the last applied
 * revision left it.
 */
export function noteFingerprint(note: Annotation) {
  const fields = [note.comment, note.kind ?? null, note.group ?? null, note.groupInstruction ?? null, note.stamp ?? null, note.resolution ?? null, note.deletedAt !== undefined, note.taskId ?? null];
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex').slice(0, 32);
}

/** Thrown when a decision names a reviewer change or note that has changed since the author saw it. */
const stale = () => fail('The reviewer or you changed this note meanwhile. Check it again.', 409, 'share_decision_stale');

export class ShareService {
  private client: ShareClient;
  private queues = new Map<string, Promise<unknown>>();
  /** Shares whose upload is running now, for "uploading" versus "failed". */
  private uploading = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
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
  private insertSnapshot(row: SnapshotRow) {
    this.db.prepare(`INSERT INTO share_snapshots(share_id, upload_id, snapshot_id, version, build_key, document, pin_dir, sha256, byte_size, page_count, state, created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.share_id, row.upload_id, row.snapshot_id, row.version, row.build_key, row.document, row.pin_dir, row.sha256, row.byte_size, row.page_count, row.state, row.created_at);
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
      publishing: this.uploading.has(row.share_id), pendingUpload: snapshots.some(snapshot => snapshot.state !== 'ready'), publishError: row.publish_error,
      reviewers, commentCount: reviewers.reduce((sum, reviewer) => sum + reviewer.commentCount, 0),
    };
  }

  /** Reviewer changes waiting for the author, as the dialog shows them. */
  deferred(projectId: string): ShareDeferredNote[] {
    const rows = this.db.prepare(`SELECT c.* FROM share_comment_notes c JOIN shares s ON s.share_id=c.share_id
      WHERE s.project_id=? AND c.annotation_id IS NOT NULL AND c.seen_revision > c.applied_revision AND c.state IN ('deferred','tombstone')`).all(projectId) as unknown as CommentRow[];
    return rows.flatMap(row => {
      const note = this.options.store.findAnnotation(projectId, row.annotation_id!);
      if (!note || note.deletedAt !== undefined) return [];
      const tombstone = row.state === 'tombstone';
      return [{ annotationId: note.id, shareId: row.share_id, operation: tombstone ? 'delete' : 'edit', body: tombstone ? null : row.pending_body ?? '',
        revision: row.seen_revision, noteRevision: noteFingerprint(note), sent: this.sent(note) }];
    });
  }

  private sent(note: Annotation) { return Boolean(note.taskId || this.options.sending?.(note.id)); }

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

  /**
   * Pins the build and reads what its upload needs. The pin is held, so no
   * cleanup removes it, until `release` runs after the caller stored the row.
   */
  private async prepare(projectId: string, document: string, buildKey: string): Promise<{ upload: Omit<SnapshotRow, 'share_id'>; release: () => void }> {
    const release = this.options.pins.hold(projectId, buildKey);
    try {
      const source = this.options.manuscripts.pinSource(projectId, buildKey);
      if (!source) throw fail('The PDF to share is no longer available. Recompile and try again.', 409);
      const pin = await this.options.pins.pin(projectId, { ...source, document: source.document ?? document });
      const bytes = await fs.promises.readFile(pin.pdf);
      if (bytes.byteLength > SHARE_LIMITS.pdfBytes) throw fail('This PDF is too large to share (the limit is 95 MB).', 413);
      if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') throw fail('Only compiled PDFs can be shared for review.', 400);
      const pageCount = await this.options.manuscripts.pageCount(projectId, buildKey);
      if (!pageCount) throw fail('This PDF has no pages to share.', 400);
      return {
        upload: { upload_id: randomUUID(), snapshot_id: null, version: null, build_key: buildKey, document, pin_dir: pin.pdf,
          sha256: createHash('sha256').update(bytes).digest('hex'), byte_size: bytes.byteLength, page_count: pageCount, state: 'staged', created_at: this.now() },
        release,
      };
    } catch (error) {
      release();
      throw error;
    }
  }

  async create(projectId: string, input: { document: unknown; buildKey: unknown; title: unknown; expiresInDays: unknown; authorName?: unknown }, credentials: RelayCredentials): Promise<PaperShare> {
    const { document, buildKey } = this.ready(projectId, input.document, input.buildKey);
    const title = String(input.title ?? '').replace(/\s+/g, ' ').trim().slice(0, SHARE_LIMITS.titleChars);
    if (!title) throw fail('Give the shared PDF a title.', 400);
    const { min, max, default: fallback } = SHARE_LIMITS.expiresInDays;
    const days = input.expiresInDays === undefined ? fallback : Number(input.expiresInDays);
    if (!Number.isInteger(days) || days < min || days > max) throw fail(`Links can last ${min} to ${max} days.`, 400);
    const authorName = typeof input.authorName === 'string' && input.authorName.trim() ? normalizeName(input.authorName).slice(0, SHARE_LIMITS.authorNameChars) : undefined;
    // Prepared before asking Relay: a build that cannot be kept creates no
    // link, and a build that changes meanwhile does not change what is shared.
    const { upload, release } = await this.prepare(projectId, document, buildKey);
    let staged: SnapshotRow;
    try {
      const created = await this.client.create(credentials.relayUrl, credentials.bearer, { title, ...(authorName ? { authorName } : {}), expiresInDays: days });
      const origin = shareOrigin(created.shareOrigin, credentials.development);
      if (typeof created.shareId !== 'string' || !/^shr_[A-Za-z0-9]+$/.test(created.shareId) || typeof created.authorKey !== 'string' || !created.authorKey)
        throw new ShareApiError('The share service answered with an unexpected share.', 502);
      staged = { ...upload, share_id: created.shareId };
      // The share and its first upload are stored together, so a crash leaves an upload to resume.
      this.options.store.transaction(() => {
        this.options.store.project(projectId);
        this.db.prepare(`INSERT INTO shares(share_id, project_id, document, title, link_url, direct_link_url, author_key, share_origin, account_user_id, status, accepting_comments, expires_at, created_at)
          VALUES(?,?,?,?,?,?,?,?,?,'active',1,?,?)`).run(created.shareId, projectId, document, title, String(created.linkUrl), String(created.directLinkUrl), created.authorKey,
          origin, credentials.userId, String(created.expiresAt), new Date(this.now()).toISOString());
        this.insertSnapshot(staged);
      });
    } finally {
      release();
      void this.releasePins(projectId).catch(() => undefined);
    }
    await this.serial(staged.share_id, () => this.publishing(staged.share_id, () => this.finish(this.share(projectId, staged.share_id), staged))).catch(() => undefined);
    return this.summary(this.share(projectId, staged.share_id));
  }

  publish(projectId: string, shareId: string, input: { document: unknown; buildKey: unknown }): Promise<PaperShare> {
    const { document, buildKey } = this.ready(projectId, input.document, input.buildKey);
    const share = this.share(projectId, shareId);
    if (share.document !== document) throw fail('This link shares another document of the paper.', 400);
    return this.serial(shareId, async () => {
      const row = this.share(projectId, shareId);
      if (this.ended(row)) throw fail('Sharing has ended for this link. Create a new link to share this PDF.', 410);
      await this.publishing(shareId, async () => {
        // An upload a crash or a failure interrupted finishes first, with its own upload_id.
        for (const pending of this.snapshots(shareId).filter(snapshot => snapshot.state !== 'ready')) await this.finish(row, pending);
        const { upload, release } = await this.prepare(projectId, document, buildKey);
        let staged: SnapshotRow | null = null;
        try {
          // The same PDF as the latest version publishes nothing.
          if (this.latestReady(shareId)?.sha256 !== upload.sha256) {
            staged = { ...upload, share_id: shareId };
            this.insertSnapshot(staged);
          }
        } finally { release(); }
        if (staged) await this.finish(row, staged);
      });
      return this.summary(this.share(projectId, shareId));
    });
  }

  /** Runs an upload: shown as uploading meanwhile, its error kept until one succeeds, and unneeded pins released after. */
  private async publishing(shareId: string, work: () => Promise<void>) {
    const projectId = (this.db.prepare('SELECT project_id FROM shares WHERE share_id=?').get(shareId) as { project_id: string } | undefined)?.project_id;
    this.uploading.add(shareId);
    try {
      await work();
      this.db.prepare('UPDATE shares SET publish_error=NULL WHERE share_id=?').run(shareId);
    } catch (error) {
      this.recordEnd(shareId, error);
      this.db.prepare('UPDATE shares SET publish_error=? WHERE share_id=?').run(errorText(error), shareId);
      throw error;
    } finally {
      this.uploading.delete(shareId);
      if (projectId) void this.releasePins(projectId).catch(() => undefined);
    }
  }

  // Each step is stored before the next, so a retry continues where it stopped.
  private async finish(share: ShareRow, row: SnapshotRow, again = true): Promise<void> {
    let current = { ...row };
    try {
      if (current.state === 'staged') {
        const reserved = await this.client.reserve(share.share_origin, share.share_id, share.author_key,
          { uploadId: current.upload_id, byteSize: current.byte_size, sha256: current.sha256, pageCount: current.page_count });
        // The service gave up on an upload left pending for a day.
        if (reserved.status === 'failed') throw fail('The upload took too long and was discarded. Publish again.', 409, 'upload_conflict');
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
    } catch (error) {
      if (!again || (error as ShareApiError)?.code !== 'upload_conflict') throw error;
      // The service no longer takes this upload_id, most often because it
      // failed a reservation left pending for a day. Its own record decides.
      const view = await this.client.view(share.share_origin, share.share_id, share.author_key);
      const remote = view.snapshots.find(snapshot => snapshot.uploadId === current.upload_id);
      if (remote?.status === 'ready') {
        this.db.prepare("UPDATE share_snapshots SET snapshot_id=?, version=?, state='ready' WHERE upload_id=?").run(remote.snapshotId, remote.version, current.upload_id);
        return;
      }
      if (remote?.status === 'pending') throw error;
      // Retired: the same pinned PDF goes up again under a fresh upload_id.
      const fresh: SnapshotRow = { ...row, upload_id: randomUUID(), snapshot_id: null, version: null, state: 'staged', created_at: this.now() };
      this.options.store.transaction(() => {
        this.db.prepare('DELETE FROM share_snapshots WHERE upload_id=?').run(current.upload_id);
        this.insertSnapshot(fresh);
      });
      await this.finish(share, fresh, false);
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
    const result = await this.serial(shareId, () => this.pull(projectId, shareId));
    if (result.error) throw result.error;
    return result.share;
  }

  /** Pulls every share of the paper that still pulls; `changes` counts what arrived, including before a failure. */
  async syncAll(projectId: string) {
    const results = await Promise.allSettled(this.pullable(projectId).map(shareId => this.serial(shareId, () => this.pull(projectId, shareId))));
    let synced = 0, failed = 0, changes = 0;
    for (const result of results) {
      if (result.status === 'rejected') { failed++; continue; }
      changes += result.value.received;
      if (result.value.error) failed++; else synced++;
    }
    return { synced, failed, changes, deferred: this.deferred(projectId).length };
  }

  /** One pull. `received` counts the changes committed, also when a later page failed with `error`. */
  private async pull(projectId: string, shareId: string): Promise<{ share: PaperShare; received: number; error?: unknown }> {
    let row = this.share(projectId, shareId), received = 0;
    if (row.final_synced_at) return { share: this.summary(row), received };
    try {
      // Whether the share has ended is read before draining: once it has,
      // no comment can arrive after the drain, so that pull is the last.
      const view = await this.client.view(row.share_origin, shareId, row.author_key);
      const ended = view.status !== 'active';
      this.db.prepare(`UPDATE shares SET view=?, title=?, status=?, accepting_comments=?, expires_at=?, ended_at=CASE WHEN ? THEN COALESCE(ended_at, ?) ELSE ended_at END WHERE share_id=?`)
        .run(JSON.stringify(view), view.title, view.status, view.acceptingComments ? 1 : 0, view.expiresAt, ended ? 1 : 0, this.now(), shareId);
      row = this.share(projectId, shareId);
      for (let page = 0; page < 10_000; page++) {
        const changes = await this.client.changes(row.share_origin, shareId, row.author_key, row.cursor, this.options.pageSize ?? SHARE_LIMITS.pageSize);
        await this.apply(projectId, row, changes);
        received += changes.changes?.length ?? 0;
        row = this.share(projectId, shareId);
        if (!changes.more || !changes.changes.length) break;
      }
      this.db.prepare('UPDATE shares SET last_synced_at=?, last_error=NULL, final_synced_at=? WHERE share_id=?').run(this.now(), ended ? this.now() : null, shareId);
    } catch (error) {
      // A share the service already purged has nothing more to pull.
      if ((error as ShareApiError)?.code === 'not_found' && this.ended(row)) this.db.prepare('UPDATE shares SET final_synced_at=? WHERE share_id=?').run(this.now(), shareId);
      this.db.prepare('UPDATE shares SET last_error=? WHERE share_id=?').run(errorText(error), shareId);
      return { share: this.summary(this.share(projectId, shareId)), received, error };
    } finally {
      if (received) void this.releasePins(projectId).catch(() => undefined);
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

  // A note is untouched when everything the author can change on it is as the
  // last applied revision left it, and no task is taking it right now.
  private untouched(note: Annotation | undefined, row: CommentRow): note is Annotation {
    return Boolean(note && row.applied_fingerprint && noteFingerprint(note) === row.applied_fingerprint && !this.options.sending?.(note.id));
  }

  private applyComment(projectId: string, share: ShareRow, comment: ShareCommentState, names: Map<string, string>, snapshots: Map<string, SnapshotRow>, placed: Map<string, { quote: string; source: Annotation['source'] } | null>) {
    const store = this.options.store, shareId = share.share_id;
    const row = this.db.prepare('SELECT * FROM share_comment_notes WHERE share_id=? AND comment_id=?').get(shareId, comment.commentId) as CommentRow | undefined;
    const body = String(comment.body ?? '').slice(0, SHARE_LIMITS.bodyChars), revision = Number(comment.revision) || 0;
    const record = (next: Omit<CommentRow, 'share_id' | 'comment_id'>) => this.db.prepare(`INSERT INTO share_comment_notes(share_id, comment_id, annotation_id, seen_revision, applied_revision, applied_body, state, pending_body, applied_fingerprint)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(share_id, comment_id) DO UPDATE SET annotation_id=excluded.annotation_id, seen_revision=excluded.seen_revision,
      applied_revision=excluded.applied_revision, applied_body=excluded.applied_body, state=excluded.state, pending_body=excluded.pending_body, applied_fingerprint=excluded.applied_fingerprint`)
      .run(shareId, comment.commentId, next.annotation_id, next.seen_revision, next.applied_revision, next.applied_body, next.state, next.pending_body, next.applied_fingerprint);
    if (!row) {
      const place = placed.get(comment.commentId), snapshot = snapshots.get(comment.snapshotId);
      // First seen already deleted, or on a page that cannot exist: nothing to show.
      if (comment.deletedAt || !place || !snapshot) {
        record({ annotation_id: null, seen_revision: revision, applied_revision: revision, applied_body: '', state: 'tombstone', pending_body: null, applied_fingerprint: null });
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
      record({ annotation_id: note.id, seen_revision: revision, applied_revision: revision, applied_body: body, state: 'applied', pending_body: null, applied_fingerprint: noteFingerprint(note) });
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
      const saved = store.saveAnnotation({ ...note, comment: body, share: { ...note.share!, revision } });
      record({ ...row, seen_revision: revision, applied_revision: revision, applied_body: body, state: 'applied', pending_body: null, applied_fingerprint: noteFingerprint(saved) });
    } else {
      record({ ...row, seen_revision: revision, state: 'deferred', pending_body: body });
    }
  }

  /**
   * The author takes the reviewer's edit or deletion, or keeps the note as it
   * is. The decision names the reviewer revision, the operation and the
   * note's revision it was shown; anything else changed meanwhile refuses it.
   */
  resolveDeferred(projectId: string, annotationId: string, input: { action?: unknown; revision?: unknown; operation?: unknown; noteRevision?: unknown }) {
    const { action } = input;
    if (action !== 'apply' && action !== 'keep') throw fail('Choose whether to use the reviewer\'s change.', 400);
    const store = this.options.store;
    let released = false;
    store.transaction(() => {
      const row = this.db.prepare(`SELECT c.* FROM share_comment_notes c JOIN shares s ON s.share_id=c.share_id WHERE s.project_id=? AND c.annotation_id=?`).get(projectId, annotationId) as CommentRow | undefined;
      const note = store.findAnnotation(projectId, annotationId);
      if (!row || !note || note.deletedAt !== undefined || row.seen_revision <= row.applied_revision || (row.state !== 'deferred' && row.state !== 'tombstone')) throw stale();
      const operation = row.state === 'tombstone' ? 'delete' : 'edit';
      if (input.revision !== row.seen_revision || input.operation !== operation || input.noteRevision !== noteFingerprint(note)) throw stale();
      if (action === 'keep') {
        // Acknowledged; the note stays the author's, so a later edit is offered again.
        this.db.prepare(`UPDATE share_comment_notes SET applied_revision=seen_revision, state=CASE WHEN state='tombstone' THEN 'tombstone' ELSE 'applied' END, pending_body=NULL WHERE share_id=? AND comment_id=?`).run(row.share_id, row.comment_id);
        return;
      }
      if (this.sent(note)) throw fail('This note was sent to a task, so it stays as it is.', 409);
      if (operation === 'delete') {
        const { deletedBatch: _batch, ...active } = note;
        store.saveAnnotation({ ...active, deletedAt: this.now() });
        this.db.prepare('UPDATE share_comment_notes SET applied_revision=seen_revision WHERE share_id=? AND comment_id=?').run(row.share_id, row.comment_id);
        released = true;
        return;
      }
      // The reviewer's new text is not what an earlier resolution answered.
      const { resolution: _resolution, ...rest } = note, body = row.pending_body ?? note.comment;
      const saved = store.saveAnnotation({ ...rest, comment: body, ...(note.share ? { share: { ...note.share, revision: row.seen_revision } } : {}) });
      this.db.prepare("UPDATE share_comment_notes SET applied_body=?, applied_revision=seen_revision, state='applied', pending_body=NULL, applied_fingerprint=? WHERE share_id=? AND comment_id=?")
        .run(body, noteFingerprint(saved), row.share_id, row.comment_id);
    });
    if (released) void this.releasePins(projectId).catch(() => undefined);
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
      this.db.prepare('UPDATE shares SET view=?, title=?, accepting_comments=?, expires_at=? WHERE share_id=?')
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
      this.db.prepare('UPDATE shares SET link_url=?, direct_link_url=? WHERE share_id=?').run(String(next.linkUrl), String(next.directLinkUrl), shareId);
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

  /**
   * At startup: forgets shares of papers that are gone, finishes uploads a
   * crash interrupted, then keeps cleaning up every hour while Papilot runs.
   */
  async resume() {
    const orphans = this.db.prepare('SELECT * FROM shares WHERE project_id NOT IN (SELECT id FROM projects)').all() as unknown as ShareRow[];
    for (const projectId of new Set(orphans.map(row => row.project_id))) {
      const rows = orphans.filter(row => row.project_id === projectId);
      this.options.store.transaction(() => {
        for (const row of rows) for (const table of ['share_comment_notes', 'share_snapshots', 'shares']) this.db.prepare(`DELETE FROM ${table} WHERE share_id=?`).run(row.share_id);
      });
      await this.removed(projectId, rows);
    }
    const pending = this.db.prepare(`SELECT DISTINCT s.project_id, s.share_id FROM share_snapshots n JOIN shares s ON s.share_id=n.share_id
      JOIN projects p ON p.id=s.project_id WHERE n.state!='ready'`).all() as { project_id: string; share_id: string }[];
    for (const { project_id: projectId, share_id: shareId } of pending) {
      await this.serial(shareId, async () => {
        const row = this.share(projectId, shareId);
        if (this.ended(row)) return;
        await this.publishing(shareId, async () => {
          for (const snapshot of this.snapshots(shareId).filter(item => item.state !== 'ready')) await this.finish(row, snapshot);
        });
      }).catch(() => undefined);
    }
    await this.upkeep();
    if (!this.timer) {
      this.timer = setInterval(() => void this.upkeep().catch(() => undefined), HOUR);
      this.timer.unref?.();
    }
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Purges shares past the service's retention and releases pins nothing needs any more. */
  async upkeep() {
    const projects = (this.db.prepare('SELECT DISTINCT project_id FROM shares').all() as { project_id: string }[]).map(row => row.project_id);
    for (const projectId of projects) this.sweep(projectId);
    for (const projectId of new Set([...projects, ...this.options.pins.list().map(pin => pin.projectId)])) await this.releasePins(projectId);
  }

  /** The secret-bearing rows of a paper's shares, read before the paper is removed. */
  rowsOf(projectId: string) {
    return this.db.prepare('SELECT * FROM shares WHERE project_id=?').all(projectId) as unknown as ShareRow[];
  }

  /**
   * After a paper is removed (Store.removeProject deletes its share rows):
   * stops its links on the service where it can, and releases its pins. A
   * link that cannot be stopped now still expires on its own.
   */
  async removed(projectId: string, rows: ShareRow[]) {
    await this.options.pins.release(projectId, new Set());
    await Promise.all(rows.filter(row => !this.ended(row)).map(row => this.client.revoke(row.share_origin, row.share_id, row.author_key).catch(() => undefined)));
  }

  // After the service's retention, the share's secrets and rows go, and pins
  // no share or note still needs are released.
  private sweep(projectId: string) {
    const rows = this.rowsOf(projectId);
    const gone = rows.filter(row => this.purgeAt(row) <= this.now() && !this.queues.has(row.share_id));
    if (!gone.length) return;
    this.options.store.transaction(() => {
      for (const row of gone) for (const table of ['share_comment_notes', 'share_snapshots', 'shares']) this.db.prepare(`DELETE FROM ${table} WHERE share_id=?`).run(row.share_id);
    });
    void this.releasePins(projectId).catch(() => undefined);
  }

  /** Releases the paper's pins that no share upload or note needs; pins being staged are held. */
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
