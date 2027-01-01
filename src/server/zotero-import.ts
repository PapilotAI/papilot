import fs from 'node:fs';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import type { LibraryNote, LibraryNoteAdd, ZoteroImportStatus } from '../shared.ts';
import { boundingRect, geometry, inferGroupFromColor, pdfRectToNormalized, pointRectFromNormalized, type Rect } from './pdf-geometry.ts';
import type { Library } from './library.ts';
import type { LibraryPapers } from './library-works.ts';
import type { LocalZotero, ZoteroAnnotation, ZoteroFile, ZoteroLibrary, ZoteroLocation } from './zotero.ts';
import { API, type WebCache } from './zotero-web.ts';

type Page = ReturnType<typeof geometry>;
type Inspection = { stamp: string; md5?: string; pages?: Record<number, Page | null> };
export type Attachment = Inspection & { file: string; hash: string };
export const attachmentStamp = (s: fs.BigIntStats) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
export function fileVersion(file: string) {
  try { return attachmentStamp(fs.statSync(file, { bigint: true })); } catch { return null; }
}

// Run the SQLite/WASM queries, PDF hashing and page-tree parsing off the
// server thread. Only the main thread writes the Papilot database.
export async function inspectAttachment(file: string, pages: number[], md5?: string): Promise<Attachment | null> {
  const stat = fs.statSync(file, { bigint: true });
  if (!stat.isFile()) return null;
  const stamp = attachmentStamp(stat), hash = createHash('sha256');
  // Verify account versions in the same pass, including downloads cached
  // by releases that trusted the catalog. Only page geometry needs a buffer.
  const checksum = md5 ? createHash('md5') : null;
  const bytes = pages.length ? fs.readFileSync(file) : undefined;
  if (bytes) {
    if (bytes.toString('latin1', 0, 5) !== '%PDF-') return null;
    checksum?.update(bytes);
    hash.update(bytes);
  } else {
    let head = true;
    for await (const chunk of fs.createReadStream(file)) {
      if (head && (chunk as Buffer).toString('latin1', 0, 5) !== '%PDF-') return null;
      head = false;
      checksum?.update(chunk);
      hash.update(chunk);
    }
    if (head) return null;
  }
  if (md5 && checksum?.digest('hex') !== md5.toLowerCase()) return null;
  const result: Attachment = { file, stamp, md5, hash: hash.digest('hex') };
  if (bytes) {
    const { PDFDocument } = await import('pdf-lib');
    const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
    const all = doc.getPages();
    if (!all.length) return null;
    result.pages = Object.fromEntries(pages.map(i => [i, all[i] ? geometry(all[i]) : null]));
  }
  return attachmentStamp(fs.statSync(file, { bigint: true })) === stamp ? result : null;
}

type Position = { pageIndex: number; rects?: number[][]; nextPageRects?: number[][]; paths?: number[][]; width?: number; rotation?: number };
type Placed = LibraryNoteAdd & Required<Pick<LibraryNote, 'zotero'>>;

// Remember the geometry of annotated pages only, even in very long books.
// A comment, a changed quote or another mark on the same page needs no I/O.
function pagesOf(marks: Placement['marks']) {
  const pages = new Set<number>();
  for (const [, mark] of marks) {
    try {
      const { pageIndex, nextPageRects }: Position = JSON.parse(mark.position);
      if (!Number.isSafeInteger(pageIndex) || pageIndex < 0) continue;
      pages.add(pageIndex);
      if (nextPageRects?.length) pages.add(pageIndex + 1);
    } catch { /* Count the bad position during placement. */ }
  }
  return [...pages];
}
function region(type: string, position: Position): number[][] {
  if (type === 'ink') {
    let left = Infinity, bottom = Infinity, right = -Infinity, top = -Infinity;
    for (const stroke of position.paths ?? []) {
      if (!Array.isArray(stroke) || !stroke.length || stroke.length % 2 || !stroke.every(Number.isFinite)) return [];
      for (let i = 0; i < stroke.length; i += 2) {
        left = Math.min(left, stroke[i]); right = Math.max(right, stroke[i]);
        bottom = Math.min(bottom, stroke[i + 1]); top = Math.max(top, stroke[i + 1]);
      }
    }
    const half = (position.width ?? 1) / 2;
    return [[left - half, bottom - half, right + half, top + half]];
  }
  if (type === 'text' && position.rotation) {
    const [x, y, r, t] = position.rects![0], angle = position.rotation * Math.PI / 180;
    const c = Math.abs(Math.cos(angle)), s = Math.abs(Math.sin(angle));
    const w = c * (r - x) + s * (t - y), h = s * (r - x) + c * (t - y);
    return [[(r + x - w) / 2, (t + y - h) / 2, (r + x + w) / 2, (t + y + h) / 2]];
  }
  return position.rects ?? [];
}

// A continuation is a second ordinary, independently editable reading note.
// Its page has its own CropBox and rotation.
function place(annotation: ZoteroAnnotation, pos: Position, pdf: Attachment, part: number): Placed | null {
  const type = annotation.type as Placed['zotero']['type'];
  if (!['highlight', 'underline', 'note', 'image', 'ink', 'text'].includes(type)) return null;
  const page = pos.pageIndex + part;
  const box = Number.isSafeInteger(pos.pageIndex) && pdf.pages?.[page];
  if (!box) return null;
  const rects: Rect[] = [];
  for (const raw of part ? pos.nextPageRects ?? [] : region(type, pos)) {
    if (!Array.isArray(raw) || raw.length !== 4 || !raw.every(Number.isFinite)) return null;
    const r = pdfRectToNormalized(raw, box.w, box.h, box.fromPdf);
    if (!r || r[2] <= r[0] || r[3] <= r[1]) return null;
    rects.push(r);
  }
  if (!rects.length) return null;
  const kind = type === 'note' ? 'sticky' : type === 'highlight' || type === 'underline' ? 'note' : 'region';
  const color = /^#[a-f0-9]{6}$/i.test(annotation.color ?? '') ? annotation.color!.slice(1).match(/../g)!.map(v => parseInt(v, 16) / 255) : null;
  const rect = boundingRect(rects);
  return { pdfHash: pdf.hash, page, kind, rect: kind === 'sticky' ? pointRectFromNormalized(rect) : rect,
    rects: kind === 'note' ? rects : undefined, quote: annotation.text ?? '', comment: annotation.comment ?? '',
    group: inferGroupFromColor(color, type), zotero: { state: 'synced', type, author: annotation.author || undefined } };
}

function byParent<T extends { parent: string }>(records: Record<string, T>) {
  const map = new Map<string, [string, T][]>();
  for (const [key, value] of Object.entries(records)) {
    if (!map.has(value.parent)) map.set(value.parent, []);
    map.get(value.parent)!.push([key, value]);
  }
  return map;
}

function liveAnnotation(library: ZoteroLibrary, annotation: ZoteroAnnotation) {
  const parent = annotation && library.files[annotation.parent]?.parent;
  return parent && library.items[parent];
}

type Source = { library: ZoteroLibrary; origin: 'local' | 'web'; stamp: string };
type Counts = NonNullable<ZoteroImportStatus['last']>;
type Problem = ZoteroImportStatus['problem'];
const batchSize = 16;
// Before asking again whether a paper that could not be read cites a removed item.
const recheckAfter = 10 * 60_000;
class PostponeAdoption extends Error {}
const emptyPapers: LibraryPapers = { papers: new Map(), cited: new Map(), unavailable: [] };
const supplement = (file: ZoteroFile) => Number(/supp|appendix|slides|poster/i.test(file.name));
type Pending = {
  library: ZoteroLibrary; key: string; attachment: string;
  marks: [string, ZoteroAnnotation][];
};
type Placement = Pending & { local: boolean; linked: boolean; pdf: Attachment | null };

export class ZoteroImport {
  private worker?: Worker;
  private requestId = 0;
  private requests = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private sources = new Map<string, ZoteroLibrary>();
  private chosen: string[];
  private last: ZoteroImportStatus['last'];
  private running: ZoteroImportStatus['running'] = null;
  private problem: Problem = null;
  private stamp?: string;
  private recheckAt = Infinity;
  private postponed?: { from: string; to: string; until: number };
  private revision = 0;
  private stopped = false;
  private waiting = new Map<string, string | null>();
  private deferred = new Map<string, Pending[]>();
  private ready = new Set<string>();
  private tasks = new Set<Promise<void>>();
  current?: (verify: boolean) => Promise<LibraryPapers>;

  constructor(private db: DatabaseSync, private library: Library) {
    db.exec(`CREATE TABLE IF NOT EXISTS zotero_files(
      library TEXT, key TEXT, parent TEXT, hash TEXT, file TEXT, PRIMARY KEY(library,key));
      CREATE INDEX IF NOT EXISTS attachments_by_hash ON zotero_files(hash);
      CREATE INDEX IF NOT EXISTS attachments_by_parent ON zotero_files(library,parent);`);
    const columns = db.prepare('PRAGMA table_info(zotero_files)').all();
    for (const column of ['inspection TEXT', 'name TEXT', 'url TEXT', 'md5 TEXT', 'supplement INTEGER']) {
      if (!columns.some(c => c.name === column.split(' ')[0])) db.exec('ALTER TABLE zotero_files ADD COLUMN ' + column);
    }
    const touch = (row: 'OLD' | 'NEW') => `UPDATE works SET updatedAt=MAX(updatedAt+1,library_now())
      WHERE id=(SELECT workId FROM zotero_items WHERE library=${row}.library AND key=${row}.parent AND active);`;
    // Query the view while the attachment is visible, before removal or after addition.
    const touchAvailable = (filter = '') => `UPDATE works SET updatedAt=MAX(updatedAt+1,library_now())
      WHERE id IN (SELECT workId FROM zotero_attachments WHERE available AND hash IS NOT NULL ${filter});`;
    db.exec(`CREATE INDEX IF NOT EXISTS attachments_by_url ON zotero_files(url) WHERE url IS NOT NULL;
      CREATE TEMP TRIGGER attachment_added AFTER INSERT ON zotero_files BEGIN ${touch('NEW')} END;
      CREATE TEMP TRIGGER attachment_removed AFTER DELETE ON zotero_files BEGIN ${touch('OLD')} END;
      CREATE TEMP TRIGGER attachment_changed AFTER UPDATE ON zotero_files
        WHEN (OLD.hash,OLD.md5,OLD.parent,OLD.supplement) IS NOT (NEW.hash,NEW.md5,NEW.parent,NEW.supplement) BEGIN ${touch('NEW')} END;
      CREATE TEMP TRIGGER attachment_moved AFTER UPDATE OF parent ON zotero_files
        WHEN OLD.parent<>NEW.parent BEGIN ${touch('OLD')} END;
      CREATE TEMP TRIGGER eligibility_changed AFTER UPDATE OF eligible ON zotero_items
        WHEN OLD.eligible<>NEW.eligible AND EXISTS(SELECT 1 FROM zotero_files WHERE library=NEW.library AND parent=NEW.key) BEGIN
        UPDATE works SET updatedAt=MAX(updatedAt+1,library_now()) WHERE id=NEW.workId;
      END;
      CREATE VIEW IF NOT EXISTS zotero_attachments AS SELECT i.workId,f.*,
        f.url IS NULL OR EXISTS (SELECT 1 FROM zotero_downloads d WHERE d.url=f.url AND d.md5=f.md5 AND d.hash=f.hash) AS available
      FROM zotero_items i
      JOIN zotero_files f ON f.library=i.library AND f.parent=i.key
      WHERE i.active AND i.eligible AND NOT EXISTS (SELECT 1 FROM settings WHERE name='zotero' AND value='off')
      AND NOT EXISTS (SELECT 1 FROM work_identities w JOIN rejected r USING(identity) WHERE w.workId=i.workId AND r.hash=f.hash);
      CREATE TEMP TRIGGER zotero_disabled BEFORE INSERT ON settings
        WHEN NEW.name='zotero' AND NEW.value='off' BEGIN ${touchAvailable()} END;
      CREATE TEMP TRIGGER zotero_enabled AFTER INSERT ON settings
        WHEN NEW.name='zotero' AND NEW.value='on' BEGIN ${touchAvailable()} END;
      CREATE TEMP TRIGGER download_added AFTER INSERT ON zotero_downloads BEGIN ${touchAvailable('AND url=NEW.url')} END;
      CREATE TEMP TRIGGER download_removed BEFORE DELETE ON zotero_downloads BEGIN ${touchAvailable('AND url=OLD.url')} END;
      CREATE VIEW IF NOT EXISTS work_pdfs AS SELECT workId,hash FROM links JOIN work_identities USING(identity)
        UNION ALL SELECT workId,hash FROM zotero_attachments JOIN pdfs USING(hash) WHERE available;`);
    this.chosen = this.setting('zoteroImport') ?? [];
    this.last = this.setting('zoteroLast');
  }
  private setting(name: string) {
    const value = this.db.prepare('SELECT value FROM settings WHERE name=?').get(name)?.value;
    return value ? JSON.parse(String(value)) : null;
  }
  private save(name: string, value: unknown) {
    this.db.prepare('INSERT OR REPLACE INTO settings VALUES(?,?)').run(name, JSON.stringify(value));
  }
  private request<T>(data: object) {
    if (!this.worker) {
      const worker = this.worker = new Worker(new URL('./zotero-import-worker.mjs', import.meta.url), { execArgv: [] });
      worker.on('message', ({ id, error, value }) => {
        const request = this.requests.get(id);
        this.requests.delete(id);
        if (error) request?.reject(new Error(error));
        else request?.resolve(value);
      });
      const failed = () => {
        if (worker !== this.worker) return;
        this.worker = undefined;
        for (const r of this.requests.values()) r.reject(new Error('Zotero reader stopped'));
        this.requests.clear();
      };
      worker.once('error', failed).once('exit', failed);
    }
    return new Promise<T>((resolve, reject) => {
      const id = ++this.requestId;
      this.requests.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.worker!.postMessage({ id, ...data });
    });
  }
  async read(location: ZoteroLocation, stamp?: string) {
    const waiting = this.running ? [] : [...this.waiting];
    const revision = this.revision;
    const { snapshot, changed } = await this.request<{ snapshot: LocalZotero | null; changed: Set<string> }>({ location, stamp, waiting });
    // A completed local download changes the PDF index but not the catalog.
    if (revision === this.revision && changed.size) {
      for (const path of changed) this.waiting.delete(path);
      for (const [item, jobs] of this.deferred) {
        if (jobs.some(job => changed.has(job.library.files[job.attachment].file!))) this.ready.add(item);
      }
      this.retry();
    }
    return snapshot;
  }
  get enabled() { return this.chosen.length > 0; }
  async idle() { while (this.tasks.size) await Promise.all(this.tasks); }
  stop() {
    this.stopped = true;
    this.revision++;
    void this.worker?.terminate();
  }
  choose(body: unknown) {
    const ids = (body as { libraries?: unknown } | null)?.libraries;
    if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string' && (this.sources.has(id) || this.chosen.includes(id)))) {
      throw Object.assign(new Error('Choose Zotero libraries to import.'), { statusCode: 400 });
    }
    this.chosen = [...new Set(ids)];
    this.save('zoteroImport', this.chosen);
  }
  private counts = new WeakMap<ZoteroLibrary, { items: number; annotations: number }>();
  status(problem: Problem, cache: WebCache | null): ZoteroImportStatus {
    const libraries = [...this.sources.values()].map(library => {
      let count = this.counts.get(library);
      if (!count) {
        count = { items: Object.keys(library.items).length, annotations: Object.values(library.annotations ?? {}).filter(a => liveAnnotation(library, a)).length };
        this.counts.set(library, count);
      }
      return { id: library.prefix, name: library.name, ...count, on: this.chosen.includes(library.prefix) };
    });
    return { libraries, running: this.running, last: this.last, problem: problem ?? this.problem,
      ...(cache?.hiddenGroups ? { hiddenGroups: true } : {}) };
  }
  private adoptionRemovals(from: string, to: string) {
    return this.db.prepare(`SELECT library,key FROM zotero_items WHERE library IN (?1,?2) AND active AND (
      key IN (SELECT key FROM zotero_ignored WHERE library IN (?1,?2)) OR
      (library=?1 AND key IN (SELECT key FROM zotero_items WHERE library=?2)))`).all(from, to);
  }

  // First sync may identify two previously independent imports. Remove
  // losing associations exactly as on a normal source deletion, in one
  // transaction with the rename so a restart never sees half the move.
  private adopt(from: string, to: string, { unchanged, ...papers }: LibraryPapers) {
    // One bibliography snapshot covers the whole transaction. If it goes
    // stale even after some items have moved, roll back the entire adoption.
    if (papers.unavailable.length || (unchanged && !unchanged())) throw new PostponeAdoption();
    const { works, notes } = this.library;
    const chosen = [...new Set(this.chosen.map(id => id === from ? to : id))];
    works.transaction(() => {
      notes.expireUndo();
      const move = (table: string) => {
        this.db.prepare(`UPDATE OR IGNORE ${table} SET library=? WHERE library=?`).run(to, from);
        this.db.prepare(`DELETE FROM ${table} WHERE library=?`).run(from);
      };
      move('zotero_ignored');
      move('ignored_collections');
      works.collections.adopt(from, to);
      notes.adoptZotero(from, to);
      for (const row of this.adoptionRemovals(from, to)) {
        const id = String(row.library), key = String(row.key);
        for (const file of this.db.prepare('SELECT key FROM zotero_files WHERE library=? AND parent=?').all(id, key)) {
          for (const mark of this.db.prepare('SELECT noteId FROM zotero_notes WHERE library=? AND attachment=? AND noteId IS NOT NULL').all(id, file.key)) {
            notes.unlinkAnnotation(String(mark.noteId));
          }
          this.release(id, String(file.key));
        }
        works.unlinkItem(id, key, papers);
      }
      this.db.prepare(`UPDATE works SET data=json_set(data,'$.zotero.primary',? || substr(json_extract(data,'$.zotero.primary'),length(?) + 1))
        WHERE id IN (SELECT workId FROM zotero_items WHERE library=?) AND instr(json_extract(data,'$.zotero.primary'),? || '/')=1`)
        .run(to, from, from, from);
      move('zotero_items');
      move('zotero_notes');
      move('zotero_files');
      const old = this.setting('zoteroSource:' + from), remote = this.setting('zoteroSource:' + to);
      if (old && (!remote || old.version >= remote.version)) this.save('zoteroSource:' + to, old);
      this.db.prepare('DELETE FROM settings WHERE name=?').run('zoteroSource:' + from);
      this.save('zoteroImport', chosen);
      this.save('zoteroUser:' + from, to);
      if (unchanged && !unchanged()) throw new PostponeAdoption();
    });
    this.chosen = chosen;
    this.postponed = undefined;
  }

  cancel() {
    this.stamp = undefined;
    this.recheckAt = Infinity;
    this.revision++;
    this.running = null;
    this.waiting.clear();
    this.deferred.clear();
    this.ready.clear();
  }

  refresh(local: LocalZotero | null, cache: WebCache | null) {
    if (this.stopped) return;
    this.sources.clear();
    const selected = new Map<string, Source>();
    for (const origin of ['web', 'local'] as const) {
      for (let library of (origin === 'local' ? local : cache)?.libraries ?? []) {
        const from = library.localPrefix, id = library.prefix;
        if (from && from === id) library.prefix = this.setting('zoteroUser:' + from) ?? from;
        if (from && from !== id && !library.newer && this.setting('zoteroUser:' + from) !== id) {
          const wait = this.postponed;
          if (wait?.from === from && wait.to === id && this.library.now < wait.until) {
            // Keep reading each side independently. Do not rename the
            // cached snapshot, since it is also used for the retry.
            library = { ...library, prefix: from };
          } else if (this.current && this.adoptionRemovals(from, id).length) {
            if (!selected.has(id)) this.sources.set(id, library);
            const stamp = JSON.stringify([from, id, local!.stamp, cache?.synced]);
            if (this.stamp === stamp) return;
            this.stamp = stamp;
            this.revision++;
            this.start(0, async (_, current) => {
              const papers = await this.current!(true);
              if (!current()) return;
              try { this.adopt(from, id, papers); }
              catch (cause) {
                if (!(cause instanceof PostponeAdoption)) throw cause;
                this.postponed = { from, to: id, until: this.library.now + recheckAfter };
              }
              this.refresh(local, cache);
            });
            return;
          } else this.adopt(from, id, emptyPapers);
        }
        if (!selected.has(library.prefix)) this.sources.set(library.prefix, library);
        if (!this.chosen.includes(library.prefix) || !library.annotations) continue;
        const last = this.setting('zoteroSource:' + library.prefix);
        if (last && origin !== last.origin && (origin === 'local' ? library.version! < last.version : library.version! <= last.version)) continue;
        // Last eligible candidate wins, so a local copy wins a tie.
        this.sources.set(library.prefix, library);
        // Backfilling a previously unread collection tree does not change
        // the account's item version, but it does change what we import.
        const stamp = origin === 'web' ? `web:${library.version}:${'collectionsRead' in library}` : local!.stamp;
        selected.set(library.prefix, { library, origin, stamp });
      }
    }
    const sources = [...selected.values()];
    const stamp = JSON.stringify([this.library.useZotero(), sources.map(s => [s.library.prefix, s.stamp, s.library.name])]);
    if (this.stamp === stamp && this.library.now < this.recheckAt) return;
    this.cancel();
    this.stamp = stamp;
    if (!sources.length) { this.problem = null; return; }
    this.start(sources.reduce((n, s) => n + Object.keys(s.library.items).length, 0),
      (running, current) => this.run(sources, running, current));
  }

  private start(total: number, run: (running: { done: number; total: number }, current: () => boolean) => Promise<Counts | undefined>) {
    const revision = this.revision, current = () => revision === this.revision;
    const task = run(this.running = { done: 0, total }, current).then(counts => {
      if (!counts || !current()) return;
      counts.at = this.library.now;
      this.save('zoteroLast', counts);
      this.problem = null;
      this.last = counts;
    }).catch(() => { if (current()) { this.problem = 'failed'; this.stamp = undefined; } })
      .finally(() => {
        this.tasks.delete(task);
        if (current()) {
          this.running = null;
          if (!this.problem) this.retry();
        }
      });
    this.tasks.add(task);
  }

  // Look up the current owners after a link, including bibliography merges.
  // Queue arrivals during a read so none cancels (or is lost to) that read.
  linked(hash: string) {
    if (this.stopped || (!this.running && !this.deferred.size)) return;
    for (const row of this.db.prepare(`SELECT DISTINCT z.library,z.key FROM work_pdfs l
      JOIN zotero_items z USING(workId) WHERE l.hash=? AND z.active`).all(hash)) {
      this.ready.add(row.library + '/' + row.key);
    }
    this.retry();
  }

  private retry() {
    if (this.running || !this.ready.size || !this.last) return;
    const jobs = [...this.ready].flatMap(item => this.deferred.get(item) ?? []);
    for (const item of this.ready) this.deferred.delete(item);
    this.ready.clear();
    if (!jobs.length) return;
    const counts = { ...this.last };
    this.start(jobs.length, async (running, current) => {
      for (let start = 0; start < jobs.length; start += batchSize) {
        await setImmediate();
        if (!current()) return;
        const batch = jobs.slice(start, start + batchSize);
        for (const job of batch) counts.waiting -= job.marks.length;
        await this.processFiles(batch, counts, current);
        if (!current()) return;
        running.done += batch.length;
      }
      return counts;
    });
  }

  private release(id: string, key: string) {
    this.db.prepare(`DELETE FROM zotero_files WHERE library=? AND key=? AND NOT EXISTS (
      SELECT 1 FROM zotero_items i JOIN works w ON w.id=i.workId WHERE i.library=zotero_files.library
        AND i.key=zotero_files.parent AND w.trashedAt IS NOT NULL)`).run(id, key);
  }

  private async inspect(id: string, key: string, file: string, pages: number[], md5?: string, stamp = fileVersion(file)) {
    if (!stamp) return null;
    const row = this.db.prepare('SELECT hash,inspection FROM zotero_files WHERE library=? AND key=?').get(id, key);
    if (row?.inspection) {
      const cached: Inspection = JSON.parse(String(row.inspection));
      if (cached.stamp === stamp && (!md5 || cached.md5 === md5) && pages.every(i => cached.pages?.[i] !== undefined)) {
        return { ...cached, file, hash: String(row.hash) };
      }
    }
    return this.request<Attachment | null>({ file, pages, md5 }).catch(() => null);
  }

  private applyFile(job: Placement, counts: Counts) {
    const { library, key, attachment, local, marks } = job, fresh = !library.newer;
    const workId = this.library.works.zoteroOwner(library.prefix, key);
    if (!workId) return;
    if (this.db.prepare(`SELECT 1 FROM zotero_files f JOIN zotero_items i ON i.library=f.library AND i.key=f.parent
      JOIN works w ON w.id=i.workId WHERE f.library=? AND f.key=? AND w.trashedAt IS NOT NULL`).get(library.prefix, attachment)) return;
    const file = library.files[attachment];
    let pdf = job.pdf;
    if (pdf && ((job.linked && this.library.works.pdf(workId)?.hash !== pdf.hash) || !this.library.registerAttachment(pdf, local))) {
      if (local) this.waiting.set(pdf.file, pdf.stamp);
      pdf = null;
    }
    const url = file.md5 ? `${API}/${library.prefix}/items/${attachment}/file` : null;
    const inspection = pdf && JSON.stringify({ stamp: pdf.stamp, md5: pdf.md5, pages: pdf.pages });
    if (!fresh) {
      const previous = this.db.prepare('SELECT parent,hash FROM zotero_files WHERE library=? AND key=?').get(library.prefix, attachment);
      if (previous && (previous.parent !== key || previous.hash !== pdf?.hash)) return;
    }
    this.db.prepare(`INSERT INTO zotero_files(library,key,parent,name,file,url,md5,supplement,hash,inspection) VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(library,key) DO UPDATE SET parent=excluded.parent,name=excluded.name,file=excluded.file,url=excluded.url,
        md5=excluded.md5,supplement=excluded.supplement,hash=excluded.hash,inspection=excluded.inspection
      WHERE (parent,name,file,url,md5,hash,inspection) IS NOT
        (excluded.parent,excluded.name,excluded.file,excluded.url,excluded.md5,excluded.hash,excluded.inspection)`)
      .run(library.prefix, attachment, key, file.name, file.file ?? null, url, file.md5 ?? null,
        supplement(file), pdf?.hash ?? null, inspection);
    if (!pdf) {
      counts.waiting += marks.length;
      if (this.library.useZotero()) {
        const parent = library.prefix + '/' + key;
        if (!this.deferred.has(parent)) this.deferred.set(parent, []);
        this.deferred.get(parent)!.push({ library, key, attachment, marks });
      }
      return;
    }
    for (const [annotationKey, annotation] of marks) {
      let first: Placed | null = null, next: Placed | null = null, continues = false;
      try {
        const position: Position = JSON.parse(annotation.position);
        first = place(annotation, position, pdf, 0);
        continues = position.nextPageRects !== undefined;
        if (continues) next = place(annotation, position, pdf, 1);
      } catch { /* An unknown position cannot be placed on this PDF. */ }
      if (!first || (continues && !next)) { counts.unsupported++; continue; }
      const position = attachment + ':' + annotation.position;
      const { notes } = this.library;
      if (notes.import(workId, library.prefix, annotationKey, 0, attachment, position, first, fresh)) counts.notes++;
      if (next) {
        if (notes.import(workId, library.prefix, annotationKey, 1, attachment, position, next, fresh)) counts.notes++;
      } else if (fresh) {
        const old = this.db.prepare('SELECT noteId FROM zotero_notes WHERE library=? AND key=? AND part=1').get(library.prefix, annotationKey);
        if (old?.noteId) notes.unlinkAnnotation(String(old.noteId));
      }
    }
  }

  // Never hold a transaction over an await. Use the same small batches for
  // a catalog read and for just the attachments that have become available.
  private async processFiles(batch: Pending[], counts: Counts, current: () => boolean) {
    const { works } = this.library, jobs: Placement[] = [];
    let cost = 0;
    const flush = () => {
      if (jobs.length) works.transaction(() => { for (const job of jobs) this.applyFile(job, counts); });
      jobs.length = 0;
      cost = 0;
    };
    for (const job of batch) {
      const { library, key, attachment, marks } = job;
      const id = library.prefix, file = library.files[attachment];
      const work = works.zoteroOwner(id, key);
      if (!work) continue;
      let pdf: Attachment | null = null, linked = false;
      if (this.library.useZotero()) {
        const pages = pagesOf(marks);
        if (file.file) {
          const stamp = fileVersion(file.file);
          pdf = await this.inspect(id, attachment, file.file, pages, undefined, stamp);
          if (!current()) return;
          if (!pdf) this.waiting.set(file.file, stamp);
          else this.waiting.delete(file.file);
        }
        if (!pdf) {
          const downloaded = this.library.downloadedZotero(id, attachment, file.md5);
          const owner = works.resolve(work);
          const existing = !downloaded && marks.length && file.md5 && owner ? works.pdf(owner) : null;
          const candidate = downloaded ?? (existing && existing.source !== 'zotero' && this.library.file(existing.hash));
          if (candidate) {
            linked = !!existing;
            pdf = await this.inspect(id, attachment, candidate, pages, file.md5);
            if (!current()) return;
          }
        }
      }
      const step = pdf ? batchSize : Math.max(1, marks.length);
      for (let i = 0; i < Math.max(1, marks.length); i += step) {
        jobs.push({ ...job, local: pdf?.file === file.file, linked, pdf, marks: marks.slice(i, i + step) });
        cost += 1 + Math.min(step, marks.length - i);
        if (cost >= batchSize * 2) {
          flush();
          await setImmediate();
          if (!current()) return;
        }
      }
    }
    flush();
  }

  private async run(sources: Source[], running: { done: number; total: number }, current: () => boolean) {
    const { works, notes } = this.library;
    const counts: Counts = { at: 0, works: 0, notes: 0, waiting: 0, unsupported: 0 };
    const imported = new Set<string>();
    let retry = false;
    notes.expireUndo();
    await setImmediate();
    const filing = new Map<string, (keys: string[]) => string[]>();
    const apply = (library: ZoteroLibrary, key: string) => {
      const record = library.items[key];
      return works.importItem(library.prefix, library.name, { key, id: key, type: record.type, fields: record.fields },
        [...new Set(record.tags.map(tag => tag.trim()).filter(Boolean))], !library.newer, filing.get(library.prefix)!(record.collections));
    };
    for (const { library, origin } of sources) {
      if (!current()) return;
      const id = library.prefix, files = byParent(library.files), annotations = byParent(library.annotations);
      const keys = Object.keys(library.items);
      // Record the accepted source with its first commit, even for an
      // empty catalog.
      let first = true;
      const write = async <T>(rows: T[], visit: (row: T) => void, after?: (batch: T[]) => Promise<void>) => {
        for (let start = 0; start < rows.length || (first && after); start += batchSize) {
          await setImmediate();
          if (!current()) return;
          const batch = rows.slice(start, start + batchSize);
          works.transaction(() => {
            if (first) {
              this.save('zoteroSource:' + id, { origin, version: library.version });
              filing.set(id, works.collections.sync(library));
            }
            first = false;
            batch.forEach(visit);
          });
          if (after) await after(batch);
        }
      };
      await write(keys, key => {
        const work = apply(library, key);
        if (work) imported.add(work);
      }, async batch => {
        const jobs: Pending[] = [];
        for (const key of batch) {
          for (const [attachment] of files.get(key) ?? []) jobs.push({ library, key, attachment, marks: annotations.get(attachment) ?? [] });
        }
        await this.processFiles(jobs, counts, current);
        if (!current()) return;
        running.done += batch.length;
      });
      if (!current()) return;
      if (library.newer) continue;
      const missing = this.db.prepare('SELECT key FROM zotero_items WHERE library=? AND active').all(id)
        .map(r => String(r.key)).filter(key => !library.items[key] && !library.unreadable?.[key]);
      const papers = (missing.length && this.current) ? await this.current(true) : emptyPapers;
      if (!current()) return;
      // If a bibliography could still save this work, keep the entire item
      // live for the next check, including its tags, attachments and notes.
      const pending = new Set<string>(), protectedFiles = new Set<string>();
      if (papers.unavailable.length || (papers.unchanged && !papers.unchanged())) {
        const gone = new Set(missing.map(key => id + '/' + key));
        for (const key of missing) {
          const work = works.zoteroOwner(id, key);
          if (work && works.untouched(work, papers) && works.zoteroKeys(work).every(item => gone.has(item))) pending.add(key);
        }
        if (pending.size) retry = true;
      }
      const removed = this.db.prepare('SELECT key,parent FROM zotero_files WHERE library=?').all(id)
        .filter(row => {
          const key = String(row.key), file = library.files[key];
          if (pending.has(String(row.parent))) { protectedFiles.add(key); return false; }
          return !library.unreadable?.[key] && (!file || file.parent !== row.parent || !library.items[file.parent]);
        });
      await write(removed, row => this.release(id, String(row.key)));
      if (!current()) return;
      const oldNotes = this.db.prepare('SELECT key,noteId,attachment FROM zotero_notes WHERE library=? AND noteId IS NOT NULL').all(id)
        .filter(row => !protectedFiles.has(String(row.attachment)) && !library.unreadable?.[String(row.key)] && !liveAnnotation(library, library.annotations[String(row.key)]));
      await write(oldNotes, row => notes.unlinkAnnotation(String(row.noteId)));
      if (!current()) return;
      await write(missing, key => {
        if (pending.has(key)) return;
        const primary = works.unlinkItem(id, key, papers);
        if (primary === false) retry = true;
        if (!primary) return;
        const prefix = primary.slice(0, primary.lastIndexOf('/')), other = primary.slice(prefix.length + 1);
        const survivor = sources.find(s => s.library.prefix === prefix)?.library;
        if (survivor?.items[other] && filing.has(prefix)) apply(survivor, other);
      });
    }
    if (!current()) return;
    if (retry) this.recheckAt = this.library.now + recheckAfter;
    counts.works = imported.size;
    return counts;
  }
}
