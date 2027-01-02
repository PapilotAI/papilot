import { Worker } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import type { DatabaseSync } from 'node:sqlite';
import type { LibraryNote, LibrarySearchMatch, LibrarySearchPage, LibraryWork } from '../shared.ts';
import type { ReviewLine } from './ai-review.ts';
import type { Library } from './library.ts';
import type { LibraryPapers } from './library-works.ts';
import { normalizePdf } from './evidence-marks.ts';

export interface Hit {
  workId: string; hash: string; page: number; text: string; marks: LibrarySearchMatch['marks'];
  start?: string; end?: string; noteId?: string; revision?: number; resume?: string; excerpt?: boolean;
}
export interface SearchQuery {
  q: string; projectId?: string; cursor?: string; workId?: string; agent?: boolean;
}
export type SearchRequest =
  | { type: 'find'; query: SearchQuery; scope?: string[] }
  | { type: 'literal'; q: string; hashes: string[] }
  | { type: 'suggest'; words: string[]; exclude: string[] }
  | { type: 'refresh' };
export type SearchResponse = { hits: Hit[]; nextCursor: string | null; indexing: LibrarySearchPage['indexing'] };
export interface SupportPage { workId: string; hash: string; lines: ReviewLine[] }

const empty: LibraryPapers = { papers: new Map(), cited: new Map(), unavailable: [] };
const stopped = () => new Error('The library search stopped.');
const changed = () => Object.assign(new Error('The library changed. Start again without the cursor.'), { code: 'LIBRARY_CURSOR_EXPIRED' });

// A position in the requested order, independent of other rows and writes.
export function libraryCursor(cursor: string | undefined, query: unknown) {
  const prefix = createHash('sha256').update(JSON.stringify(query)).digest('hex').slice(0, 24) + ':';
  const next = (...position: (string | number)[]) => prefix + Buffer.from(JSON.stringify(position)).toString('base64url');
  if (!cursor) return { next, after: [] };
  if (!cursor.startsWith(prefix)) throw changed();
  let after: (string | number)[];
  try { after = JSON.parse(Buffer.from(cursor.slice(prefix.length), 'base64url').toString()); }
  catch { throw changed(); }
  if (!Array.isArray(after) || !after.length || !after.every(value => typeof value === 'string' || Number.isSafeInteger(value))) throw changed();
  return { next, after };
}

// The server owns all decisions about which work a PDF belongs to. The worker
// sees only disposable snapshots, never a writable connection to the library.
export class LibrarySearch {
  private worker?: Worker;
  private pending = new Map<number, { resolve: (result: unknown) => void; reject: (error: Error) => void }>();
  private serial = 0;
  private version = '';
  private closed = false;
  private timer?: NodeJS.Timeout;
  constructor(private library: Library, private db: DatabaseSync) {}

  private start() {
    const worker = this.worker = new Worker(new URL('./library-search-worker.mjs', import.meta.url), { execArgv: [], workerData: this.library.dir });
    worker.on('message', ({ id, result, error, read, repair }) => {
      if (this.worker !== worker) return;
      if (read) {
        // Reuse Library's pending PDFium job, including its negative cache for
        // scans, encrypted files and failed extractions.
        void this.library.text(read, repair).catch(() => null).then(() => {
          if (this.worker === worker) worker.postMessage({ ready: read });
        });
        return;
      }
      const call = this.pending.get(id);
      this.pending.delete(id);
      if (!this.pending.size) worker.unref();
      if (error) call?.reject(Object.assign(new Error(error.message), error));
      else call?.resolve(result);
    });
    worker.on('error', error => this.lost(worker, error));
    worker.once('exit', () => this.lost(worker, stopped()));
    worker.unref();
    this.version = '';
    // Pick up additions even when no search is open. No work on quiet ticks.
    this.timer = setInterval(() => {
      if (this.revision() !== this.version) this.warm();
    }, 2000).unref();
    return worker;
  }
  private lost(worker: Worker, error: Error) {
    if (this.worker !== worker) return;
    clearInterval(this.timer);
    this.worker = undefined;
    for (const call of this.pending.values()) call.reject(error);
    this.pending.clear();
  }
  async stop() {
    this.closed = true;
    const worker = this.worker;
    if (!worker) return;
    this.lost(worker, stopped());
    await worker.terminate();
  }
  private revision() {
    return this.db.prepare("SELECT total_changes() || ':' || data_version AS version FROM pragma_data_version").get()!.version as string;
  }
  private request<T>(request: SearchRequest): Promise<T> {
    if (this.closed) return Promise.reject(stopped());
    const worker = this.worker ?? this.start();
    this.version = this.revision();
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      worker.ref();
      this.pending.set(id, { resolve: result => resolve(result as T), reject });
      worker.postMessage({ id, request });
    });
  }
  warm() {
    if (this.worker && this.version === this.revision()) return;
    void this.request({ type: 'refresh' }).catch(error => { if (!this.closed) console.warn('Could not index the library.', error); });
  }

  // Look up only the winning works, including the final external file check.
  // Never serve an old hash, a retired work, or an edited/deleted note from
  // a query that began before the change.
  current(id: string, hash: string, papers = empty) {
    const works = this.library.works;
    if (works.live(id) !== id) return;
    const work = works.get(id, papers);
    if (work.pdf?.hash === hash) return work;
  }
  hasPdf() {
    const rows = this.db.prepare('SELECT DISTINCT workId FROM work_pdfs JOIN works ON id=workId WHERE trashedAt IS NULL').iterate();
    for (const { workId } of rows) if (this.library.works.pdf(String(workId))) return true;
    return false;
  }
  note(id: string): LibraryNote | undefined {
    const row = this.db.prepare(`SELECT workId,createdAt,updatedAt,data FROM work_notes WHERE id=? AND expiresAt IS NULL
      AND workId IN (SELECT id FROM works WHERE trashedAt IS NULL)`).get(id);
    if (row) return { ...JSON.parse(String(row.data)), id, workId: row.workId, createdAt: row.createdAt, updatedAt: row.updatedAt };
  }
  // Count links in SQLite. Only the visible works need metadata and live
  // filesystem checks, even when the CLI requests a list with PDF hashes.
  list(project: string, papers: LibraryPapers, cursor?: string) {
    const { after, next } = libraryCursor(cursor, ['list', project, 'all']);
    if (cursor && (after.length !== 2 || typeof after[0] !== 'number' || typeof after[1] !== 'string')) throw changed();
    const total = Number(this.db.prepare('SELECT count(*) AS n FROM works WHERE trashedAt IS NULL').get()!.n);
    const withPdf = Number(this.db.prepare('SELECT count(DISTINCT workId) AS n FROM work_pdfs JOIN works ON id=workId WHERE trashedAt IS NULL').get()!.n);
    const where = after.length ? 'AND (createdAt < ? OR (createdAt = ? AND id > ?))' : '';
    const rows = this.db.prepare('SELECT id,createdAt FROM works WHERE trashedAt IS NULL ' + where + ' ORDER BY createdAt DESC,id LIMIT 41')
      .all(...(after.length ? [after[0], ...after] : []));
    const works = [];
    let size = 0;
    for (const row of rows) {
      if (works.length === 40) break;
      const work = this.library.works.get(String(row.id), papers);
      const key = work.citedBy.find(item => item.id === project)?.keys[0] ?? null;
      const item = { key, cited: !!key, workId: work.id, title: work.title, authors: work.authors.join('; '), year: String(work.year ?? ''),
        pdf: !!work.pdf, pdfHash: work.pdf?.hash, pages: work.pdf?.pages ?? undefined };
      if (JSON.stringify(item).length > 11000) {
        item.title = item.title.slice(0, 600) + '…';
        item.authors = item.authors.slice(0, 600) + '…';
      }
      size += JSON.stringify(item).length + 1;
      if (works.length && size > 11000) break;
      works.push(item);
    }
    const last = rows[works.length - 1];
    return { works, total, withPdf, nextCursor: works.length < rows.length ? next(Number(last.createdAt), String(last.id)) : null };
  }

  private async place(notes: LibraryNote[]) {
    const byWork = new Map<string, LibraryNote[]>();
    for (const note of notes) {
      const group = byWork.get(note.workId) ?? [];
      group.push(note);
      byWork.set(note.workId, group);
    }
    for (const [id, group] of byWork) {
      if (this.library.works.live(id) === id) await this.library.notes.place(id, group);
    }
  }

  async notes(project: string, papers: LibraryPapers, all: boolean, filter?: string, cursor?: string) {
    const keys = new Map<string, string>();
    for (const [id, cited] of papers.cited) {
      const names = cited.find(item => item.id === project)?.keys;
      if (names?.length) keys.set(id, filter && names.includes(filter) ? filter : names[0]);
    }
    const selected = filter && ([...keys].find(([, key]) => key === filter)?.[0] ?? this.library.works.live(filter));
    if (filter && (!selected || (!all && !keys.has(selected)))) {
      if (cursor) throw changed();
      throw new Error('Unknown work in this scope. Use library_list.');
    }
    const scope = selected ? [selected] : all ? null : [...keys.keys()];
    const { after, next } = libraryCursor(cursor, ['notes', project, all, filter, selected]);
    const [work, page, created, id, skip = 0, revision] = after;
    if (cursor && (after.length !== (skip ? 6 : 4) || typeof work !== 'string' || typeof page !== 'number' ||
      typeof created !== 'number' || typeof id !== 'string')) throw changed();
    if (typeof skip !== 'number' || skip < 0 || (skip && typeof revision !== 'number')) throw changed();
    let offset = skip;
    const where = 'AND workId IN (SELECT id FROM works WHERE trashedAt IS NULL)' + (scope ? ' AND workId IN (SELECT value FROM json_each(?))' : '');
    const order = "workId,json_extract(data,'$.page'),createdAt,id";
    const resume = after.length ? 'AND (' + order + ') ' + (offset ? '>=' : '>') + ' (?,?,?,?)' : '';
    const rows = this.db.prepare('SELECT id FROM work_notes WHERE expiresAt IS NULL ' + where + ' ' + resume + ' ORDER BY ' + order + ' LIMIT 41')
      .all(...(scope ? [JSON.stringify(scope)] : []), ...after.slice(0, 4));
    if (offset && rows[0]?.id !== id) throw changed();
    const notes = [], sources: LibraryNote[] = [];
    let size = 0;
    for (const row of rows) {
      if (notes.length === 40) break;
      const note = this.note(String(row.id));
      if (!note || (offset && note.updatedAt !== revision)) throw changed();
      const { workId, id } = note, key = keys.get(workId) ?? null;
      const length = Math.max(note.quote.length, note.comment.length);
      // Count serialized characters, including escaped newlines and quotes.
      let end = Math.min(length, offset + 10000);
      const item = { key, workId, ...(all ? { cited: !!key } : {}), id, page: note.page + 1, pdfHash: note.pdfHash,
        quote: '', comment: '', offset: offset || undefined, stale: undefined as boolean | undefined };
      for (;;) {
        item.quote = note.quote.slice(offset, end);
        item.comment = note.comment.slice(offset, end);
        if (JSON.stringify(item).length <= 10500) break;
        if (end <= offset + 1) throw new Error('The citation key is too long to return this note.');
        end = offset + Math.floor((end - offset) / 2);
      }
      size += JSON.stringify(item).length + 24;
      if (notes.length && size > 11000) break;
      notes.push(item);
      sources.push(note);
      offset = end < length ? end : 0;
      if (offset) break;
    }
    const last = sources.at(-1);
    const nextCursor = last && (offset || notes.length < rows.length)
      ? next(last.workId, last.page, last.createdAt, last.id, ...(offset ? [offset, last.updatedAt] : [])) : null;
    await this.place(sources);
    for (const [i, source] of sources.entries()) {
      if (this.library.works.live(source.workId) !== source.workId) throw changed();
      if (source.placement === null) notes[i].stale = true;
      if (source.placement) {
        notes[i].pdfHash = source.placement.pdfHash;
        notes[i].page = source.placement.page + 1;
      }
    }
    return { notes, nextCursor };
  }
  async find(query: SearchQuery, papers: LibraryPapers) {
    const { projectId } = query;
    let scope: string[] | undefined;
    if (projectId) {
      const ids = new Set(this.db.prepare('SELECT workId FROM collected WHERE projectId=?').all(projectId).map(row => String(row.workId)));
      for (const [id, citations] of papers.cited) if (citations.some(item => item.id === projectId)) ids.add(id);
      scope = [...ids].sort();
    }
    const { hits, ...page } = await this.request<SearchResponse>({ type: 'find', query, scope });
    const notes = new Map<string, LibraryNote>();
    for (const hit of hits) if (hit.noteId) {
      const note = this.note(hit.noteId);
      if (!note || note.workId !== hit.workId || note.updatedAt !== hit.revision) continue;
      notes.set(note.id, note);
    }
    await this.place([...notes.values()]);
    const works = new Map<string, LibraryWork>();
    const matches = hits.flatMap(hit => {
      const { workId, text, noteId } = hit;
      if (this.library.works.live(workId) !== workId) return [];
      const work = works.get(workId) ?? this.library.works.get(workId, papers);
      works.set(workId, work);
      if (projectId && ![...work.citedBy, ...work.collectedFor].some(item => item.id === projectId)) return [];
      const pdfHash = work.pdf?.hash ?? null;
      let { page, marks } = hit, stale = false;
      if (noteId) {
        const note = notes.get(noteId), latest = this.note(noteId);
        if (!note || latest?.workId !== workId || latest.updatedAt !== hit.revision) return [];
        const position = note.placement === null ? null : note.placement ?? note;
        if (position && position.pdfHash === pdfHash) {
          page = position.page + 1;
          marks = (position.rects?.length ? position.rects : [position.rect]).map(rect => ({ page, rect }));
        } else { stale = true; marks = []; }
      } else if (pdfHash !== hit.hash) return [];
      return [{ workId, pdfHash, page, marks, text, ...(noteId ? { noteId } : {}), ...(stale ? { stale } : {}),
        title: work.title, authors: work.authors, year: work.year,
        ...(query.agent ? { resume: hit.resume } : {}),
        ...(query.agent && hit.excerpt ? { read: { tool: noteId ? 'library_notes' : 'library_read', scope: 'all', key: workId,
          ...(noteId ? {} : { start: hit.start }) } } : {}),
        ...(query.agent && !noteId ? { start: hit.start, end: hit.end } : {}) }];
    });
    return { ...page, matches } satisfies LibrarySearchPage;
  }

  // The original paper search is literal, including punctuation and inside
  // words. A token-only filter would silently lose such matches.
  async literal(q: string, hashes: string[]) {
    return new Set(await this.request<string[]>({ type: 'literal', q, hashes }));
  }
  support(words: string[], exclude: string[]) {
    return this.request<SupportPage[]>({ type: 'suggest', words, exclude });
  }
  async ready(signal: AbortSignal) {
    while (!signal.aborted && await this.request({ type: 'refresh' })) await setTimeout(100, undefined, { signal });
  }

  private catalogCache?: { projectId: string; version: string; rows: { id: string; title: string; text: string }[] };
  catalog(projectId: string) {
    const version = this.revision();
    if (this.catalogCache?.version === version && this.catalogCache.projectId === projectId) return this.catalogCache.rows;
    const found = this.db.prepare(`SELECT id,title,byline,projectId IS NOT NULL AS saved
      FROM works LEFT JOIN collected ON id=workId AND projectId=? WHERE trashedAt IS NULL ORDER BY saved DESC, createdAt DESC, id`).all(projectId);
    const rows = found.map(row => ({ id: String(row.id), title: normalizePdf(String(row.title)), text: normalizePdf(String(row.byline)) }));
    this.catalogCache = { projectId, version, rows };
    return rows;
  }
}
