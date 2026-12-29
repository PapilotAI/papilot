// The author side of share links (docs/share-links.md, "Author side").
//
// A link shares versions of one document's PDF: version 1 is the build the
// author sees when the link is created, each later one the build shown when
// the author updates the link. Every version's folder stays in the paper's
// build cache, and its row records where it is, so comments are located on it
// after a restart too. Syncing first asks whether the share has ended, then
// pulls its change window page by page: each new comment is located on the
// version it was made on, outside any transaction, then one synchronous
// transaction re-reads the live notes, applies the page and advances the
// cursor, which makes a replayed page a no-op. Afterwards, and apart from
// uploads and pulls, comments made on earlier versions are found in the
// latest one, and the places found are stored with the service.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  SHARE_LIMITS, shareAuthorId, shareDisplayName, shareEmail,
  type ShareAuthorView, type ShareChangesResponse, type ShareCommentState, type SharePlacement, type ShareRect,
} from '../../share-contract.ts';
import type { Annotation, Author, PaperShare, PaperShares } from '../../shared.ts';
import type { KeptBuild, Manuscripts } from '../manuscript.ts';
import type { Store } from '../store.ts';
import { ShareApiError, ShareClient, shareOrigin } from './client.ts';

interface ShareRow {
  share_id: string; project_id: string; document: string; title: string; link_url: string; author_key: string; share_origin: string;
  account_user_id: string | null; status: string; expires_at: string; created_at: string;
  cursor: number; last_synced_at: number | null; last_error: string | null; ended_at: number | null; final_synced_at: number | null; view: string | null;
}
/** One version of a share's PDF: the build it is, and its upload. Only the last version can be waiting for its upload. */
interface VersionRow {
  share_id: string; version: number; build_key: string; build: string; sha256: string; byte_size: number; page_count: number;
  uploaded_at: number | null; upload_error: string | null;
}
/**
 * A comment as this computer has it. The note it became, the change last applied and the reviewer's text last put on
 * the note. The version it was made on, with its mark there and the text that PDF has under it; `page` is null for a
 * mark that version cannot have. Whether the reviewer took it back, and the latest version it was placed for, found or not.
 */
interface NoteRow {
  share_id: string; comment_id: string; annotation_id: string | null; seq: number; body: string;
  version: number; kind: string | null; page: number | null; rect: string | null; rects: string | null; quote: string;
  deleted: number; placed_version: number;
}
/** A paper's share with the build caches its versions are in, read before its rows go. */
type RemovedShare = ShareRow & { caches: (string | undefined)[] };
type Place = { quote: string; source: Annotation['source'] };

/** Relay credentials for creating a share: a Connect token, or the development bearer. */
export interface RelayCredentials { relayUrl: string; bearer: string; userId: string | null; development: boolean }

export interface ShareServiceOptions {
  store: Store;
  manuscripts: Manuscripts;
  client?: ShareClient;
  /** A note being sent to a task right now, which a reviewer edit must not change. */
  sending?: (annotationId: string) => boolean;
  now?: () => number;
  /** Changes per pull request; the service allows up to 500. */
  pageSize?: number;
}

const DAY = 86_400_000, HOUR = 3_600_000;
const errorText = (error: unknown) => String((error as Error)?.message || error).slice(0, 300);
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
// The service stores names this way already; a name from it is still read as untrusted text.
const normalizeName = (value: unknown) => shareDisplayName(String(value ?? ''), SHARE_LIMITS.displayNameChars) || 'Reviewer';
/** A reviewer as their notes name them: `email` only for one who signed in. */
type Person = { name: string; email?: string };
const personOf = (reviewer: { displayName?: unknown; email?: unknown } | undefined): Person => {
  const email = shareEmail(reviewer?.email);
  return { name: normalizeName(reviewer?.displayName), ...(email ? { email } : {}) };
};
const guestAuthor = (shareId: string, participantId: string, who: Person): Author => ({ id: shareAuthorId(shareId, participantId), name: who.name, kind: 'guest', ...(who.email ? { email: who.email } : {}) });
const unexpected = () => new ShareApiError('The share service answered with something unexpected.', 502);
const validRect = (rect: unknown): rect is ShareRect => Array.isArray(rect) && rect.length === 4 && rect.every(value => typeof value === 'number' && Number.isFinite(value))
  && 0 <= rect[0] && rect[0] <= rect[2] && rect[2] <= 1 && 0 <= rect[1] && rect[1] <= rect[3] && rect[3] <= 1;
const buildOf = (version: VersionRow): KeptBuild => JSON.parse(version.build) as KeptBuild;
/** The version reviewers open: the latest whose PDF the service has. */
const uploaded = (versions: VersionRow[]) => versions.findLast(version => version.uploaded_at !== null);
/** The version whose upload has not finished. */
const unfinished = (versions: VersionRow[]) => versions.findLast(version => version.uploaded_at === null);

export class ShareService {
  private client: ShareClient;
  private queues = new Map<string, Promise<unknown>>();
  /** Shares whose upload is running now, for "uploading" versus "failed". */
  private uploading = new Set<string>();
  /** Shares whose comments are being placed now; `again` asks for one more run after this one. */
  private placing = new Map<string, { again: boolean; done: Promise<void> }>();
  private keeping: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | null = null;
  private now: () => number;

  constructor(private options: ShareServiceOptions) {
    this.client = options.client ?? new ShareClient();
    this.now = options.now ?? Date.now;
  }

  private get db() { return this.options.store.db; }

  // One operation per share at a time: uploading, syncing and stopping.
  private serial<T>(shareId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(shareId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(work);
    this.queues.set(shareId, next);
    void next.catch(() => undefined).then(() => { if (this.queues.get(shareId) === next) this.queues.delete(shareId); });
    return next;
  }

  private share(projectId: string, shareId: string): ShareRow {
    const row = this.db.prepare('SELECT * FROM share_links WHERE share_id=? AND project_id=?').get(shareId, projectId) as ShareRow | undefined;
    if (!row) throw new ShareApiError('This share link was not found.', 404);
    return row;
  }
  /** A share's versions, oldest first. Every share has its first from the moment it is stored. */
  private versions(shareId: string) {
    return this.db.prepare('SELECT * FROM share_link_versions WHERE share_id=? ORDER BY version').all(shareId) as unknown as VersionRow[];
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
    const rows = this.db.prepare('SELECT * FROM share_links WHERE project_id=? ORDER BY created_at DESC').all(projectId) as unknown as ShareRow[];
    return { shares: rows.map(row => this.summary(row)), ...extra };
  }

  private summary(row: ShareRow): PaperShare {
    const view = row.view ? JSON.parse(row.view) as ShareAuthorView : null;
    const reviewers = (view?.participants ?? []).map(reviewer => {
      const who = personOf(reviewer);
      return { participantId: reviewer.participantId, displayName: who.name, ...(who.email ? { email: who.email } : {}), commentCount: reviewer.commentCount };
    });
    // Until a newer version's upload has finished, the link shares the last one that did.
    const versions = this.versions(row.share_id), latest = uploaded(versions), pending = unfinished(versions), shared = latest ?? versions[0]!;
    // What the paper shows now: a build that is running or failed still shows the PDF before it.
    const shown = this.options.manuscripts.cachedBuild(row.project_id, row.document)?.key;
    return {
      shareId: row.share_id, document: row.document, title: row.title, status: this.status(row),
      version: shared.version, buildKey: shared.build_key, current: !shown || shown === shared.build_key,
      // Reviewers can open the link once its first PDF is there.
      linkUrl: latest ? row.link_url : null, expiresAt: row.expires_at, createdAt: row.created_at,
      pendingVersion: pending?.version ?? null, uploading: this.uploading.has(row.share_id), uploadError: pending?.upload_error ?? null,
      pullable: !row.final_synced_at, lastSyncedAt: row.last_synced_at, lastError: row.last_error,
      reviewers, commentCount: reviewers.reduce((sum, reviewer) => sum + reviewer.commentCount, 0),
    };
  }

  // ---- Creating and uploading --------------------------------------------

  /** The build the author sees, compiled and ready, as a PDF of this paper. */
  private ready(projectId: string, document: unknown, buildKey: unknown) {
    if (typeof document !== 'string' || !document || typeof buildKey !== 'string' || !buildKey) throw new ShareApiError('Choose the PDF to share.', 400);
    const build = this.options.manuscripts.cachedBuild(projectId, document);
    if (build?.status === 'failed') throw new ShareApiError('The paper did not compile. Fix the errors, then share it.', 409);
    if (!build || build.status !== 'ready') throw new ShareApiError('Wait for the PDF to finish compiling, then share it.', 409);
    if (build.key !== buildKey || (build.document && build.document !== document)) throw new ShareApiError('The PDF shown has changed. Check it, then share it.', 409);
    if (!build.pdf || !/\.pdf$/i.test(build.pdf)) throw new ShareApiError('Only compiled PDFs can be shared for review.', 400);
    return { document, buildKey };
  }

  async create(projectId: string, input: { document: unknown; buildKey: unknown; title: unknown; expiresInDays: unknown; authorName?: unknown }, credentials: RelayCredentials): Promise<PaperShare> {
    const { document, buildKey } = this.ready(projectId, input.document, input.buildKey);
    const title = String(input.title ?? '').replace(/\s+/g, ' ').trim().slice(0, SHARE_LIMITS.titleChars);
    if (!title) throw new ShareApiError('Give the shared PDF a title.', 400);
    const { min, max, default: fallback } = SHARE_LIMITS.expiresInDays;
    const days = input.expiresInDays === undefined ? fallback : Number(input.expiresInDays);
    if (!Number.isInteger(days) || days < min || days > max) throw new ShareApiError(`Links can last ${min} to ${max} days.`, 400);
    const authorName = typeof input.authorName === 'string' ? shareDisplayName(input.authorName, SHARE_LIMITS.authorNameChars) || undefined : undefined;
    // Read before asking Relay: a PDF that cannot be shared creates no link.
    const pdf = await this.read(projectId, buildKey);

    const created = await this.client.create(credentials.relayUrl, credentials.bearer, { title, ...(authorName ? { authorName } : {}), expiresInDays: days });
    if (!created || typeof created !== 'object') throw unexpected();
    const origin = shareOrigin(created.shareOrigin, credentials.development), shareId = created.shareId, linkUrl = String(created.linkUrl);
    const named = typeof shareId === 'string' && /^shr_[A-Za-z0-9]+$/.test(shareId) && typeof created.authorKey === 'string' && Boolean(created.authorKey);
    try {
      // The link the author sends opens the viewer on that origin and nowhere else.
      if (!named || !linkUrl.startsWith(`${origin}/#`) || !Number.isFinite(Date.parse(created.expiresAt))) throw unexpected();
      // Stored with what its upload needs, so a crash leaves an upload to resume.
      this.options.store.transaction(() => {
        this.options.store.project(projectId);
        this.db.prepare(`INSERT INTO share_links(share_id, project_id, document, title, link_url, author_key, share_origin, account_user_id, status, expires_at, created_at)
          VALUES(?,?,?,?,?,?,?,?,'active',?,?)`).run(shareId, projectId, document, title, linkUrl, created.authorKey, origin, credentials.userId, String(created.expiresAt), new Date(this.now()).toISOString());
        this.addVersion(shareId, 1, buildKey, pdf);
      });
    } catch (error) {
      // The service has a share that this computer will not keep: stop it there, so nothing stays open under the account.
      if (named) await this.client.revoke(origin, shareId, created.authorKey).catch(() => undefined);
      throw error;
    }
    // The hourly upkeep writes the cache's list again if this write fails.
    await this.keepBuilds([pdf.build.cache]).catch(() => undefined);
    await this.serial(shareId, () => this.upload(shareId, pdf.bytes)).catch(() => undefined);
    return this.summary(this.share(projectId, shareId));
  }

  /**
   * The PDF of a build the author sees, read once with what a version records
   * of it, so a recompile meanwhile does not change what is shared.
   */
  private async read(projectId: string, buildKey: string) {
    const build = this.options.manuscripts.keptBuild(projectId, buildKey);
    if (!build) throw new ShareApiError('The PDF to share is no longer available. Recompile and try again.', 409);
    const bytes = await fs.promises.readFile(build.pdf);
    if (bytes.byteLength > SHARE_LIMITS.pdfBytes) throw new ShareApiError('This PDF is too large to share (the limit is 95 MB).', 413);
    if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') throw new ShareApiError('Only compiled PDFs can be shared for review.', 400);
    const pageCount = await this.options.manuscripts.pageCount(projectId, buildKey);
    if (!pageCount) throw new ShareApiError('This PDF has no pages to share.', 400);
    return { build, bytes, sha256: sha256(bytes), pageCount };
  }

  private addVersion(shareId: string, version: number, buildKey: string, pdf: Awaited<ReturnType<ShareService['read']>>) {
    this.db.prepare('INSERT INTO share_link_versions(share_id, version, build_key, build, sha256, byte_size, page_count) VALUES(?,?,?,?,?,?,?)')
      .run(shareId, version, buildKey, JSON.stringify(pdf.build), pdf.sha256, pdf.bytes.byteLength, pdf.pageCount);
  }

  /**
   * Uploads the PDF the author sees as the link's next version. The link stays
   * the same, and reviewers open the new version once its upload has finished.
   */
  update(projectId: string, shareId: string, input: { document: unknown; buildKey: unknown }): Promise<PaperShare> {
    this.share(projectId, shareId);
    return this.serial(shareId, async () => {
      const share = this.share(projectId, shareId);
      if (this.ended(share)) throw new ShareApiError('Sharing has ended for this link. Create a new link to share this PDF.', 410);
      if (input.document !== share.document) throw new ShareApiError('This link shares another document of this paper.', 400);
      const { buildKey } = this.ready(projectId, input.document, input.buildKey);
      const last = this.versions(shareId).at(-1)!;
      // A version is the latest plus one, so the one on its way has to arrive first.
      if (last.uploaded_at === null) throw new ShareApiError('The last update of this link has not finished uploading. Retry that upload first.', 409);
      const pdf = await this.read(projectId, buildKey);
      if (pdf.sha256 === last.sha256) throw new ShareApiError('This link already shares this PDF.', 409);
      this.options.store.transaction(() => {
        // A share removed while the PDF was read takes no version.
        this.share(projectId, shareId);
        this.addVersion(shareId, last.version + 1, buildKey, pdf);
      });
      await this.keepBuilds([pdf.build.cache]).catch(() => undefined);
      await this.upload(shareId, pdf.bytes).catch(() => undefined);
      return this.summary(this.share(projectId, shareId));
    });
  }

  /** Uploads the version that is waiting once more, after a failure or an interruption. */
  retryUpload(projectId: string, shareId: string): Promise<PaperShare> {
    this.share(projectId, shareId);
    return this.serial(shareId, async () => {
      if (this.ended(this.share(projectId, shareId))) throw new ShareApiError('Sharing has ended for this link. Create a new link to share this PDF.', 410);
      await this.upload(shareId);
      return this.summary(this.share(projectId, shareId));
    });
  }

  // The PDF its version recorded: the service answers a version's own PDF
  // sent again as stored, so an upload whose answer was lost just runs again.
  private async upload(shareId: string, bytes?: Uint8Array) {
    const row = this.db.prepare('SELECT * FROM share_links WHERE share_id=?').get(shareId) as ShareRow | undefined;
    const version = unfinished(this.versions(shareId));
    if (!row || !version) return;
    this.uploading.add(shareId);
    try {
      const pdf = bytes ?? await fs.promises.readFile(buildOf(version).pdf).catch(() => null);
      if (!pdf || sha256(pdf) !== version.sha256) throw new ShareApiError('The PDF of this link is no longer available. Create a new link.', 409);
      await this.client.upload(row.share_origin, shareId, row.author_key, version.version, pdf, version.sha256, version.page_count);
      this.db.prepare('UPDATE share_link_versions SET uploaded_at=?, upload_error=NULL WHERE share_id=? AND version=?').run(this.now(), shareId, version.version);
    } catch (error) {
      this.recordEnd(shareId, error);
      this.db.prepare('UPDATE share_link_versions SET upload_error=? WHERE share_id=? AND version=?').run(errorText(error), shareId, version.version);
      throw error;
    } finally {
      this.uploading.delete(shareId);
    }
    // Comments made on the versions before it are looked for in the new one.
    this.placeSoon(shareId);
  }

  // A revoked or expired share answers 410; it ends locally too.
  private recordEnd(shareId: string, error: unknown) {
    const code = (error as ShareApiError)?.code;
    if (code === 'revoked' || code === 'expired') this.db.prepare('UPDATE share_links SET status=?, ended_at=COALESCE(ended_at, ?) WHERE share_id=?').run(code, this.now(), shareId);
  }

  // ---- Syncing ----------------------------------------------------------

  /** Pulls every share of the paper that still pulls; `changes` counts what arrived, including before a failure. */
  async syncAll(projectId: string) {
    const results = await Promise.allSettled(this.pullable(projectId).map(shareId => this.serial(shareId, () => this.pull(projectId, shareId))));
    let synced = 0, failed = 0, changes = 0;
    for (const result of results) {
      if (result.status === 'rejected') { failed++; continue; }
      changes += result.value.received;
      if (result.value.failed) failed++; else synced++;
    }
    return { synced, failed, changes };
  }

  /** One pull. `received` counts the changes committed, also when a later page failed. */
  private async pull(projectId: string, shareId: string): Promise<{ received: number; failed: boolean }> {
    let row = this.share(projectId, shareId), received = 0;
    if (row.final_synced_at) return { received, failed: false };
    try {
      // Whether the share has ended is read before draining: once it has,
      // no comment can arrive after the drain, so that pull is the last.
      const view = await this.client.view(row.share_origin, shareId, row.author_key);
      if (!['active', 'revoked', 'expired'].includes(view?.status) || !Number.isFinite(Date.parse(view.expiresAt))) throw unexpected();
      const ended = view.status !== 'active';
      this.db.prepare('UPDATE share_links SET view=?, status=?, expires_at=?, ended_at=CASE WHEN ? THEN COALESCE(ended_at, ?) ELSE ended_at END WHERE share_id=?')
        .run(JSON.stringify(view), view.status, view.expiresAt, ended ? 1 : 0, this.now(), shareId);
      // A version the service has was uploaded, whatever became of the upload's answer.
      for (const stored of Array.isArray(view.versions) ? view.versions : []) this.db.prepare('UPDATE share_link_versions SET uploaded_at=?, upload_error=NULL WHERE share_id=? AND version=? AND sha256=? AND uploaded_at IS NULL')
        .run(this.now(), shareId, Number(stored?.version), String(stored?.pdf?.sha256));
      row = this.share(projectId, shareId);
      for (let page = 0; page < 10_000; page++) {
        const changes = await this.client.changes(row.share_origin, shareId, row.author_key, row.cursor, this.options.pageSize ?? SHARE_LIMITS.pageSize);
        await this.apply(projectId, row, changes);
        received += changes.changes?.length ?? 0;
        row = this.share(projectId, shareId);
        if (!changes.more || !changes.changes.length) break;
      }
      this.db.prepare('UPDATE share_links SET last_synced_at=?, last_error=NULL, final_synced_at=? WHERE share_id=?').run(this.now(), ended ? this.now() : null, shareId);
      // The notes are in. An ended share takes no placement: no reviewer can open it.
      if (!ended) this.placeSoon(shareId);
    } catch (error) {
      // A share the service already purged has nothing more to pull.
      if ((error as ShareApiError)?.code === 'not_found' && this.ended(row)) this.db.prepare('UPDATE share_links SET final_synced_at=? WHERE share_id=?').run(this.now(), shareId);
      this.db.prepare('UPDATE share_links SET last_error=? WHERE share_id=?').run(errorText(error), shareId);
      return { received, failed: true };
    }
    return { received, failed: false };
  }

  private noteRow(shareId: string, commentId: string) {
    return this.db.prepare('SELECT * FROM share_link_notes WHERE share_id=? AND comment_id=?').get(shareId, commentId) as NoteRow | undefined;
  }

  private async apply(projectId: string, share: ShareRow, page: ShareChangesResponse) {
    const store = this.options.store, shareId = share.share_id;
    const people = new Map<string, Person>();
    try { for (const reviewer of (share.view ? JSON.parse(share.view) as ShareAuthorView : null)?.participants ?? []) people.set(reviewer.participantId, personOf(reviewer)); } catch { /* Names arrive with the page. */ }
    for (const reviewer of page.participants ?? []) people.set(reviewer.participantId, personOf(reviewer));
    const versions = new Map(this.versions(shareId).map(version => [version.version, version]));

    // 1. Outside any transaction: where each new comment is on the version it was made on, and in the source.
    const placed = new Map<string, Place | null>();
    for (const change of page.changes ?? []) {
      if (change.type !== 'comment' || change.comment.deleted || placed.has(change.comment.commentId) || this.noteRow(shareId, change.comment.commentId)) continue;
      const comment = change.comment, version = versions.get(comment.version);
      // Text marks carry a box per line; a region or a point has only `rect`.
      const rects = Array.isArray(comment.rects) ? comment.rects : [];
      if (!version || !Number.isInteger(comment.page) || comment.page < 0 || comment.page >= version.page_count || !validRect(comment.rect)
        || rects.length > SHARE_LIMITS.rectsPerComment || !rects.every(validRect)) { placed.set(comment.commentId, null); continue; }
      try {
        const located = await this.locate(projectId, version, { kind: comment.kind, page: comment.page, rect: comment.rect, rects });
        placed.set(comment.commentId, { quote: located.quote || '', source: located.source ?? null });
      } catch {
        // A note without its source lines still carries the comment, as PDF import does.
        placed.set(comment.commentId, { quote: '', source: null });
      }
    }

    // 2. One synchronous transaction over the live rows.
    store.transaction(() => {
      // A share removed meanwhile takes nothing; a replayed page re-applies to no effect.
      if (!this.db.prepare('SELECT 1 FROM share_links WHERE share_id=?').get(shareId)) return;
      // The paper's notes, read once for a run of joins and renames and again after a comment changed them.
      let notes: Annotation[] | null = null;
      for (const change of page.changes ?? []) {
        if (change.type === 'participant') {
          // A rename, or an account that took or left the reviewer: their notes say who they are now.
          const who = personOf(change.participant), author = guestAuthor(shareId, change.participant.participantId, who);
          people.set(change.participant.participantId, who);
          notes = (notes ?? store.annotations(projectId, true)).map(note => {
            if (note.share?.shareId !== shareId || note.share.participantId !== change.participant.participantId || note.author?.id !== author.id) return note;
            // A note sent to a task keeps the name it was sent with. The address is in no prompt and follows the
            // account on every note, so a deleted account leaves its address on none.
            const name = note.taskId ? note.author.name : who.name;
            return note.author.name === name && note.author.email === who.email ? note
              : store.saveAnnotation({ ...note, author: { ...(note.author.color ? { color: note.author.color } : {}), ...author, name } });
          });
          continue;
        }
        this.applyComment(projectId, share, versions.get(change.comment.version), change.seq, change.comment, people, placed);
        notes = null;
      }
      this.db.prepare('UPDATE share_links SET cursor=MAX(cursor, ?) WHERE share_id=?').run(page.cursor, shareId);
    });
  }

  /** What a version's PDF has under a mark, and its source lines. The reviewer's quote is only what their viewer read; the PDF says what is there. */
  private async locate(projectId: string, version: VersionRow, mark: { kind: string | null; page: number; rect: ShareRect; rects: ShareRect[] }) {
    // After a restart, a version's build is where its row recorded it.
    this.options.manuscripts.recall(projectId, version.build_key, buildOf(version));
    return this.options.manuscripts.locate(projectId, version.build_key, mark.page, mark.rect, mark.rects, '', undefined, { point: mark.kind === 'point' });
  }

  // A reviewer's edit or deletion changes their note only while it still has
  // the text they last gave it and the author has not sent or resolved it.
  private theirs(note: Annotation, row: NoteRow) {
    return note.comment === row.body && !note.taskId && !note.resolution && !this.options.sending?.(note.id);
  }

  // What arrives is the comment as the reviewer last sent it: `sentAt` is the
  // only time it has, and `deleted` a deletion they sent.
  private applyComment(projectId: string, share: ShareRow, version: VersionRow | undefined, seq: number, comment: ShareCommentState, people: Map<string, Person>, placed: Map<string, Place | null>) {
    const store = this.options.store, shareId = share.share_id;
    const row = this.noteRow(shareId, comment.commentId);
    // A replayed or older change does nothing.
    if (row && seq <= row.seq) return;
    // A comment's version and mark are set once, with its row; later changes move its note, text and deletion.
    const record = (annotationId: string | null, body: string, mark?: { kind: string | null; page: number; rect: ShareRect; rects: ShareRect[]; quote: string }) => this.db.prepare(
      `INSERT INTO share_link_notes(share_id, comment_id, annotation_id, seq, body, deleted, version, kind, page, rect, rects, quote) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(share_id, comment_id) DO UPDATE SET annotation_id=excluded.annotation_id, seq=excluded.seq, body=excluded.body, deleted=excluded.deleted`).run(
      shareId, comment.commentId, annotationId, seq, body, comment.deleted ? 1 : 0, version?.version ?? 0,
      mark?.kind ?? null, mark?.page ?? null, mark ? JSON.stringify(mark.rect) : null, mark ? JSON.stringify(mark.rects) : null, mark?.quote ?? '');
    const sent = Date.parse(comment.sentAt), sentAt = Number.isFinite(sent) ? sent : this.now();
    // Unicode's other line breaks become "\n", the one a note and a prompt already handle.
    const body = Array.from(String(comment.body ?? '').replace(/[\u0085\u2028\u2029]/g, '\n')).slice(0, SHARE_LIMITS.bodyChars).join('');
    const from = { author: guestAuthor(shareId, comment.participantId, people.get(comment.participantId) ?? { name: 'Reviewer' }),
      share: { shareId, commentId: comment.commentId, participantId: comment.participantId } };
    if (!row) {
      const place = placed.get(comment.commentId);
      // First seen already deleted, or with a mark its version cannot have: nothing to show, and nothing to place.
      if (comment.deleted || !place || !version) return void record(null, '');
      const rects = Array.isArray(comment.rects) && comment.rects.length ? comment.rects : undefined;
      const kind = comment.kind === 'delete' || comment.kind === 'point' ? comment.kind : null;
      // A note on the build of the version it was made on; the workspace shows it on newer builds like any note.
      const note = store.saveAnnotation({
        id: randomUUID(), projectId, document: share.document, key: version.build_key, page: comment.page, rect: comment.rect,
        ...(rects ? { rects } : {}), ...(kind ? { kind } : {}),
        comment: body, quote: place.quote, source: place.source, createdAt: sentAt, ...from,
      });
      return void record(note.id, body, { kind, page: comment.page, rect: comment.rect, rects: rects ?? [], quote: place.quote });
    }
    let note = row.annotation_id ? store.findAnnotation(projectId, row.annotation_id) : undefined;
    // The author deleted the note (or it never was one): it stays that way.
    if (!note || note.deletedAt !== undefined) return void record(row.annotation_id, row.body);
    // Signing in moved the comment to the reviewer's account: the note follows them, unless it was sent.
    if (note.share?.participantId !== comment.participantId && !note.taskId) note = store.saveAnnotation({ ...note, ...from });
    const theirs = this.theirs(note, row);
    if (comment.deleted) {
      if (theirs) {
        const { deletedBatch: _batch, ...active } = note;
        store.saveAnnotation({ ...active, deletedAt: this.now() });
      }
      return void record(row.annotation_id, row.body);
    }
    if (body === row.body) return void record(row.annotation_id, row.body);
    if (theirs) {
      store.saveAnnotation({ ...note, comment: body });
      return void record(note.id, body);
    }
    // The author changed, sent or resolved the note: it stays as it is, and
    // the reviewer's new text arrives as a new note at the same place.
    const next = store.saveAnnotation({
      id: randomUUID(), projectId, ...(note.document ? { document: note.document } : {}), key: note.key, page: note.page, rect: note.rect,
      ...(note.rects ? { rects: note.rects } : {}), ...(note.kind ? { kind: note.kind } : {}),
      comment: body, quote: note.quote, source: note.source, createdAt: sentAt, ...from,
    });
    record(next.id, body);
  }

  // ---- Placing ------------------------------------------------------------

  // Placing reads whole PDFs, so it runs apart from uploads and pulls: one run
  // per share at a time, and a request made meanwhile runs once more after it.
  // Nobody waits for it, and what fails in it stays here.
  private placeSoon(shareId: string) {
    const running = this.placing.get(shareId);
    if (running) { running.again = true; return; }
    const run = { again: false, done: Promise.resolve() };
    this.placing.set(shareId, run);
    run.done = (async () => {
      try { do { run.again = false; await this.place(shareId); } while (run.again); }
      catch { /* The next pull places again. */ }
      finally { this.placing.delete(shareId); }
    })();
  }

  /** Resolves once no share's comments are being placed, for tests. */
  async settled() {
    while (this.placing.size) await Promise.all([...this.placing.values()].map(run => run.done));
  }

  /**
   * Reviewers see a comment made on an earlier version where it sits in the
   * latest one. Only this computer can tell where that is. Each comment not
   * yet placed for the latest version is looked for in its PDF, from its mark
   * on the PDF of its own version, by the rule that shows a note on a newer
   * build; the places found go to the service. Found or not, the comment is
   * then recorded as placed for that version, and not looked for again.
   */
  private async place(shareId: string) {
    const share = this.db.prepare('SELECT * FROM share_links WHERE share_id=?').get(shareId) as ShareRow | undefined;
    if (!share || this.ended(share)) return;
    const versions = this.versions(shareId), latest = uploaded(versions);
    if (!latest) return;
    // The reviewer's view of their own comment: what the author did with its note does not matter here.
    const waiting = this.db.prepare('SELECT * FROM share_link_notes WHERE share_id=? AND deleted=0 AND version<? AND placed_version<? ORDER BY rowid')
      .all(shareId, latest.version, latest.version) as unknown as NoteRow[];
    if (!waiting.length) return;
    const own = new Map(versions.map(version => [version.version, version])), target = buildOf(latest).pdf;
    const there = new Map<string, boolean>(), exists = (file: string) => there.get(file) ?? (there.set(file, fs.existsSync(file)), there.get(file)!);
    // A mark can be found while the PDF it is on and the latest one are both still in the build cache.
    const marks: { commentId: string; previous: string; page: number; rect: ShareRect; rects?: ShareRect[]; quote: string }[] = [];
    for (const note of waiting) {
      const version = own.get(note.version), previous = version && buildOf(version).pdf;
      if (note.page === null || !note.rect || !version || !previous || !exists(target) || !exists(previous)) continue;
      const rect = JSON.parse(note.rect) as ShareRect, rects = JSON.parse(note.rects || '[]') as ShareRect[];
      let quote = note.quote;
      // Marked text is found by the text under it. When that could not be read as the comment arrived, it is read
      // now and kept; a mark that still cannot be read is not found, like a passage that is gone.
      if (!quote && rects.length) {
        quote = await this.locate(share.project_id, version, { kind: note.kind, page: note.page, rect, rects }).then(located => located.quote || '', () => '');
        if (quote) this.db.prepare("UPDATE share_link_notes SET quote=? WHERE share_id=? AND comment_id=? AND quote=''").run(quote, shareId, note.comment_id);
      }
      marks.push({ commentId: note.comment_id, previous, page: note.page, rect, ...(rects.length ? { rects } : {}), quote });
    }
    const places = await this.options.manuscripts.placeMarks(target, marks.map(({ commentId: _comment, ...mark }) => mark));
    const found: SharePlacement[] = [];
    places.forEach((place, index) => {
      // Checked as the service checks it, which refuses a whole request for one placement.
      const rects = place?.rects ?? [];
      if (place && Number.isInteger(place.page) && place.page >= 0 && place.page < latest.page_count && validRect(place.rect)
        && rects.length <= SHARE_LIMITS.rectsPerComment && rects.every(validRect)) found.push({ commentId: marks[index].commentId, page: place.page, rect: place.rect, rects });
    });
    const record = (commentIds: string[]) => this.options.store.transaction(() => {
      for (const commentId of commentIds) this.db.prepare('UPDATE share_link_notes SET placed_version=? WHERE share_id=? AND comment_id=? AND placed_version<?').run(latest.version, shareId, commentId, latest.version);
    });
    const placed = new Set(found.map(placement => placement.commentId));
    record(waiting.filter(note => !placed.has(note.comment_id)).map(note => note.comment_id));
    for (let at = 0; at < found.length; at += SHARE_LIMITS.placementsPerRequest) {
      const batch = found.slice(at, at + SHARE_LIMITS.placementsPerRequest);
      try { await this.client.placements(share.share_origin, shareId, share.author_key, latest.version, batch); }
      // These stay unrecorded, and the next pull looks for them again.
      catch (error) { return this.recordEnd(shareId, error); }
      record(batch.map(placement => placement.commentId));
    }
  }

  /** Stops sharing, then pulls once more: comments made before the end still arrive. */
  revoke(projectId: string, shareId: string) {
    this.share(projectId, shareId);
    return this.serial(shareId, async () => {
      const row = this.share(projectId, shareId);
      if (row.status === 'active') {
        await this.client.revoke(row.share_origin, shareId, row.author_key).catch(error => {
          // Already ended, or no longer known to the service: the link is dead either way.
          if (!['revoked', 'expired', 'not_found'].includes((error as ShareApiError)?.code ?? '')) throw error;
        });
        this.db.prepare("UPDATE share_links SET status='revoked', ended_at=COALESCE(ended_at, ?) WHERE share_id=?").run(this.now(), shareId);
      }
      await this.pull(projectId, shareId);
      return this.summary(this.share(projectId, shareId));
    });
  }

  // ---- Upkeep -------------------------------------------------------------

  /**
   * At startup: forgets shares of papers that are gone, finishes uploads a
   * crash interrupted, then keeps cleaning up every hour while Papilot runs.
   */
  async resume() {
    const orphans = this.withCaches(this.db.prepare('SELECT * FROM share_links WHERE project_id NOT IN (SELECT id FROM projects)').all() as unknown as ShareRow[]);
    if (orphans.length) {
      this.forget(orphans);
      await this.removed(orphans);
    }
    const pending = this.db.prepare('SELECT * FROM share_links WHERE share_id IN (SELECT share_id FROM share_link_versions WHERE uploaded_at IS NULL)').all() as unknown as ShareRow[];
    for (const row of pending) if (!this.ended(row)) await this.serial(row.share_id, () => this.upload(row.share_id)).catch(() => undefined);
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

  /** Forgets shares past the service's retention and records the builds the others still need. */
  async upkeep() {
    const rows = this.withCaches(this.db.prepare('SELECT * FROM share_links').all() as unknown as ShareRow[]);
    for (const projectId of new Set(rows.map(row => row.project_id))) this.sweep(projectId);
    await this.keepBuilds(rows.flatMap(row => row.caches));
  }

  private withCaches(rows: ShareRow[]): RemovedShare[] {
    return rows.map(row => ({ ...row, caches: this.versions(row.share_id).map(version => buildOf(version).cache) }));
  }

  /** The secret-bearing rows of a paper's shares, with where their versions' builds are, read before the paper is removed. */
  rowsOf(projectId: string) {
    return this.withCaches(this.db.prepare('SELECT * FROM share_links WHERE project_id=?').all(projectId) as unknown as ShareRow[]);
  }

  /**
   * After a paper is removed (Store.removeProject deletes its share rows):
   * stops its links on the service where it can, and lets their builds go.
   * A link that cannot be stopped now still expires on its own.
   */
  async removed(rows: RemovedShare[]) {
    await Promise.all([
      ...rows.filter(row => !this.ended(row)).map(row => this.client.revoke(row.share_origin, row.share_id, row.author_key).catch(() => undefined)),
      // A failed write leaves these builds on the list, which costs disk space only.
      this.keepBuilds(rows.flatMap(row => row.caches)).catch(() => undefined),
    ]);
  }

  /**
   * After the paper's folder moved: its build cache moved with it, so the
   * build of every version of its shares is recorded at its new place and
   * kept there.
   */
  async moved(projectId: string, root: string) {
    const versions = this.db.prepare('SELECT * FROM share_link_versions WHERE share_id IN (SELECT share_id FROM share_links WHERE project_id=?)').all(projectId) as unknown as VersionRow[];
    if (!versions.length) return;
    const cache = await this.options.manuscripts.buildCache(root);
    for (const version of versions) {
      const build = buildOf(version), old = build.cache;
      if (!old || old === cache) continue;
      const move = <T extends string | undefined>(file: T): T => (file === old || file?.startsWith(old + path.sep) ? cache + file.slice(old.length) : file) as T;
      const next: KeptBuild = { ...build, pdf: move(build.pdf), root: move(build.root), cwd: move(build.cwd), cache };
      // A paper pointed at another copy of its folder left the build where it was.
      if (!fs.existsSync(next.pdf)) continue;
      this.db.prepare('UPDATE share_link_versions SET build=? WHERE share_id=? AND version=?').run(JSON.stringify(next), version.share_id, version.version);
    }
    await this.keepBuilds([cache]).catch(() => undefined);
  }

  private forget(rows: ShareRow[]) {
    this.options.store.transaction(() => {
      for (const row of rows) for (const table of ['share_link_notes', 'share_link_versions', 'share_links']) this.db.prepare(`DELETE FROM ${table} WHERE share_id=?`).run(row.share_id);
    });
  }

  // After the service's retention, the share's secrets and rows go, and the
  // builds of its versions are kept only while notes are on them, like any other build.
  private sweep(projectId: string) {
    const gone = this.rowsOf(projectId).filter(row => this.purgeAt(row) <= this.now() && !this.queues.has(row.share_id));
    if (!gone.length) return;
    this.forget(gone);
    void this.keepBuilds(gone.flatMap(row => row.caches)).catch(() => undefined);
  }

  /**
   * Writes, for each of these build caches, the folders the versions of its
   * share links still need (`pinned-share.json`), which every cleanup of the
   * cache keeps. One write at a time, each from the rows as they are then.
   */
  private keepBuilds(caches: (string | undefined)[]) {
    const wanted = new Set(caches.filter((cache): cache is string => Boolean(cache)));
    const run = this.keeping.then(async () => {
      const folders = new Map([...wanted].map(cache => [cache, new Set<string>()]));
      for (const version of this.db.prepare('SELECT * FROM share_link_versions').all() as unknown as VersionRow[]) {
        const { cache, folder } = buildOf(version);
        if (cache && folder) folders.get(cache)?.add(folder);
      }
      for (const [cache, kept] of folders) if (fs.existsSync(cache)) await this.options.manuscripts.keepShared(cache, kept);
    });
    this.keeping = run.catch(() => undefined);
    return run;
  }

  /** Shares that still pull comments, for the workspace's periodic sync. */
  pullable(projectId: string) {
    return (this.db.prepare('SELECT share_id FROM share_links WHERE project_id=? AND final_synced_at IS NULL').all(projectId) as { share_id: string }[]).map(row => row.share_id);
  }
}
