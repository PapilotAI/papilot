import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { NOTE_GROUPS } from '../note-groups.ts';
import type { LibraryNote, LibraryNoteAdd, LibraryNoteEdit, LibraryNotes, LibraryNoteUndo } from '../shared.ts';
import type { ExportNote } from './annotated-pdf.ts';
import { zoteroId } from './library-works.ts';
import type { Library } from './library.ts';
import type { Rect } from './pdf-geometry.ts';
import { PdfReader } from './pdf-reader.ts';

const undoMs = 60_000;
const error = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
const invalid = () => error(400, 'Invalid reading note.');
const conflict = () => error(409, 'This note changed in another window. Reopen it to see the latest version.');
const unlinked = () => error(409, 'This PDF is no longer linked to the work.');
function location(note: LibraryNote, hash: string) {
  const place = note.placement === undefined ? note : note.placement;
  return place?.pdfHash === hash ? place : undefined;
}
const digest = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const validRect = (rect: Rect) => Array.isArray(rect) && rect.length === 4 && rect.every(n => Number.isFinite(n) && n >= 0 && n <= 1)
  && rect[0] < rect[2] && rect[1] < rect[3];

function validate(body: LibraryNoteEdit, keys: string[]) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.keys(body).length || Object.keys(body).some(key => !keys.includes(key))
    || ('comment' in body && typeof body.comment !== 'string')
    || (body.group != null && !NOTE_GROUPS.some(group => group === body.group))) throw invalid();
}

function anchor(body: LibraryNoteAdd): LibraryNoteAdd {
  validate(body, ['pdfHash', 'kind', 'page', 'rect', 'rects', 'quote', 'comment', 'group']);
  const { pdfHash, kind, page, rect, rects, quote, comment, group } = body;
  if (typeof pdfHash !== 'string' || !/^[a-f0-9]{64}$/.test(pdfHash) || !Number.isSafeInteger(page) || page < 0
    || !validRect(rect) || (rects !== undefined && (!Array.isArray(rects) || !rects.every(r => validRect(r)
      && r[0] >= rect[0] && r[1] >= rect[1] && r[2] <= rect[2] && r[3] <= rect[3])))
    || typeof quote !== 'string' || typeof comment !== 'string' || group === null
    || !['note', 'sticky', 'region'].includes(kind) || (kind === 'sticky' && (group || !comment.trim()))
    || (kind === 'note' ? !quote.trim() : rects?.length)) throw invalid();
  return { pdfHash, kind, page, rect, rects: kind === 'note' ? rects?.length ? rects : [rect] : undefined, quote, comment, group };
}

interface Row {
  workId: string; id: string; data: string; requestHash: string; createdAt: number; updatedAt: number; expiresAt: number | null;
}

function unpack({ workId, id, data, createdAt, updatedAt }: Row): LibraryNote {
  return { ...JSON.parse(data), workId, id, createdAt, updatedAt };
}

export class ReadingNotes {
  private reader = new PdfReader();
  constructor(private db: DatabaseSync, private library: Library, private now: () => number) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS work_notes(
        id TEXT PRIMARY KEY, workId TEXT NOT NULL REFERENCES works(id) ON DELETE CASCADE,
        data TEXT NOT NULL, requestHash TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, expiresAt INTEGER);
      -- A removed note leaves a null noteId, even after the undo window.
      CREATE TABLE IF NOT EXISTS zotero_notes(
        library TEXT, key TEXT, part INTEGER, noteId TEXT UNIQUE REFERENCES work_notes(id) ON DELETE SET NULL,
        PRIMARY KEY(library,key,part));
      CREATE INDEX IF NOT EXISTS notes_by_work ON work_notes(workId);
      CREATE INDEX IF NOT EXISTS notes_by_expiry ON work_notes(expiresAt) WHERE expiresAt IS NOT NULL;
    `);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('zotero_notes') WHERE name='attachment'").get()) {
      db.exec('ALTER TABLE zotero_notes ADD COLUMN attachment TEXT');
    }
  }
  stop() { void this.reader.stop(); }

  private canonical(id: string) {
    const work = this.library.works.resolve(id);
    if (!work) throw error(404, 'This work is no longer in the library.');
    return work;
  }
  private file(id: string, hash: string) {
    if (this.library.works.pdf(id)?.hash !== hash) throw unlinked();
    const file = this.library.file(hash);
    if (!file) throw unlinked();
    return file;
  }
  private row(id: string) {
    return this.db.prepare('SELECT * FROM work_notes WHERE id=?').get(id) as unknown as Row | undefined;
  }
  private write<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      this.db.exec('COMMIT');
      return result;
    } catch (cause) { this.db.exec('ROLLBACK'); throw cause; }
  }

  // Deleting a work deletes its notes, so a window that has not seen this change must review the work first.
  private touch(workId: string, now: number) {
    this.db.prepare('UPDATE works SET updatedAt=MAX(updatedAt+1,?) WHERE id=?').run(now, workId);
  }

  async add(work: string, id: string, body: LibraryNoteAdd) {
    if (typeof id !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)) throw invalid();
    const data = JSON.stringify(anchor(body)), requestHash = digest(data);
    const retry = () => {
      const row = this.row(id);
      if (!row) return;
      if (row.workId !== this.canonical(work) || row.requestHash !== requestHash || row.expiresAt !== null) throw conflict();
      return unpack(row);
    };
    const previous = retry();
    if (previous) return previous;
    // Snapshot page counts omit trailing images and can be null for scans.
    const file = this.file(work, body.pdfHash);
    const { pages } = await this.reader.readingNotes(file, []).catch(() => { throw error(422, 'Couldn’t open the PDF.'); });
    if (body.page >= pages) throw invalid();
    return this.write(() => {
      const existing = retry();
      if (existing) return existing;
      this.file(work, body.pdfHash);
      const now = this.now(), workId = this.canonical(work);
      this.db.prepare('INSERT INTO work_notes(id,workId,data,requestHash,createdAt,updatedAt) VALUES(?,?,?,?,?,?)')
        .run(id, workId, data, requestHash, now, now);
      this.touch(workId, now);
      return unpack(this.row(id)!);
    });
  }

  change(work: string, id: string, revision: string, action: 'edit' | 'delete' | 'restore', patch?: LibraryNoteEdit) {
    if (typeof revision !== 'string' || !/^\d+$/.test(revision) || !Number.isSafeInteger(Number(revision))) throw invalid();
    if (action === 'edit') validate(patch!, ['comment', 'group']);
    return this.write(() => {
      const workId = this.canonical(work), row = this.row(id), now = this.now();
      if (!row || row.workId !== workId || (row.expiresAt !== null && row.expiresAt <= now)) throw error(404, 'This note is no longer available.');
      if (row.updatedAt !== Number(revision) || (action === 'restore') !== (row.expiresAt !== null)) throw conflict();
      const updatedAt = Math.max(now, row.updatedAt + 1);
      const data: LibraryNote = JSON.parse(row.data);
      if (action === 'edit') {
        if (data.zotero) data.zotero.state = 'edited';
        if (patch!.comment !== undefined) data.comment = patch!.comment;
        if (patch!.group !== undefined) data.group = patch!.group ?? undefined;
        if (data.kind === 'sticky' && !data.comment.trim()) throw invalid();
      }
      const expiresAt = action === 'delete' ? now + undoMs : null;
      // The undo token belongs to the original work. Resolve a moved
      // attachment only on restore, while the old token is still usable.
      const owner = action === 'restore' && data.zotero?.state === 'synced' && this.db.prepare(`
        SELECT i.workId FROM zotero_notes n JOIN zotero_files f ON f.library=n.library AND f.key=n.attachment
        JOIN zotero_items i ON i.library=f.library AND i.key=f.parent WHERE n.noteId=? AND i.active`).get(id)?.workId;
      if (owner && owner !== workId) this.touch(String(owner), now);
      this.db.prepare('UPDATE work_notes SET workId=?,data=?,updatedAt=?,expiresAt=? WHERE id=?')
        .run(owner || workId, JSON.stringify(data), updatedAt, expiresAt, id);
      this.touch(workId, now);
      return expiresAt ? { id, updatedAt, expiresAt } satisfies LibraryNoteUndo : unpack(this.row(id)!);
    });
  }

  // Zotero identities are independent of content. Even two identical
  // highlights, or one also made by the author, are separate notes.
  import(workId: string, library: string, key: string, part: number, attachment: string, position: string,
    note: LibraryNoteAdd & Pick<LibraryNote, 'zotero'>, current: boolean) {
    const link = this.db.prepare('SELECT noteId,attachment FROM zotero_notes WHERE library=? AND key=? AND part=?').get(library, key, part);
    const now = this.now(), requestHash = digest(position);
    if (link) {
      if (!link.noteId) return false;
      const row = this.row(String(link.noteId))!;
      if (!this.library.works.live(row.workId)) return false;
      const previous = unpack(row);
      if (!current || previous.zotero?.state === 'edited') return row.expiresAt === null;
      // Replacing a PDF alone does not move existing coordinates. Use
      // the same quote relocation as for notes made in Papilot.
      if (row.requestHash === requestHash) {
        note.pdfHash = previous.pdfHash;
        note.rect = previous.rect;
        note.rects = previous.rects;
      }
      const data = JSON.stringify(note);
      if (link.attachment !== attachment) {
        this.db.prepare('UPDATE zotero_notes SET attachment=? WHERE noteId=?').run(attachment, row.id);
      }
      if (row.expiresAt !== null) {
        // Undo still uses the deletion revision. Keep the pending content
        // current without making the note visible or invalidating that token.
        this.db.prepare('UPDATE work_notes SET data=?,requestHash=? WHERE id=?').run(data, requestHash, row.id);
        return false;
      }
      if (row.data === data && row.workId === workId && row.requestHash === requestHash) return true;
      if (row.workId !== workId) this.touch(row.workId, now);
      this.db.prepare('UPDATE work_notes SET workId=?,data=?,requestHash=?,updatedAt=? WHERE id=?')
        .run(workId, data, requestHash, Math.max(now, row.updatedAt + 1), row.id);
    } else {
      const derived = zoteroId(library, key, part);
      const id = this.row(derived) ? randomUUID() : derived;
      this.db.prepare('INSERT INTO work_notes(id,workId,data,requestHash,createdAt,updatedAt) VALUES(?,?,?,?,?,?)')
        .run(id, workId, JSON.stringify(note), requestHash, now, now);
      this.db.prepare('INSERT INTO zotero_notes(library,key,part,noteId,attachment) VALUES(?,?,?,?,?)')
        .run(library, key, part, id, attachment);
    }
    this.touch(workId, now);
    return true;
  }

  // First sync can reveal two imports of the same annotation. Preserve
  // deletions and their undo tokens first, then author edits. Detaching a
  // second edited note must never delete the author's content.
  adoptZotero(from: string, to: string) {
    const collisions = this.db.prepare(`SELECT a.noteId AS local,b.noteId AS account,
        l.expiresAt AS localUndo,r.expiresAt AS remoteUndo,json_extract(l.data,'$.zotero.state') AS state
      FROM zotero_notes a JOIN zotero_notes b USING(key,part)
      LEFT JOIN work_notes l ON l.id=a.noteId LEFT JOIN work_notes r ON r.id=b.noteId
      WHERE a.library=? AND b.library=?`).all(from, to);
    for (const row of collisions) {
      const preferLocal = !row.local || (row.account && !row.remoteUndo && (row.localUndo || row.state === 'edited'));
      const discard = preferLocal ? row.account : row.local;
      if (!discard) continue;
      this.unlinkAnnotation(String(discard));
      this.db.prepare('DELETE FROM zotero_notes WHERE noteId=?').run(discard);
    }
  }

  unlinkAnnotation(id: string) {
    const row = this.row(id);
    if (!row || row.expiresAt !== null || unpack(row).zotero?.state !== 'synced' || !this.library.works.live(row.workId)) return;
    this.db.prepare('DELETE FROM zotero_notes WHERE noteId=?').run(id);
    this.db.prepare('DELETE FROM work_notes WHERE id=?').run(id);
    this.touch(row.workId, this.now());
  }

  expireUndo() {
    this.db.prepare('DELETE FROM work_notes WHERE expiresAt<=?').run(this.now());
  }

  async list(work: string): Promise<LibraryNotes> {
    this.expireUndo();
    const workId = this.canonical(work);
    const rows = this.db.prepare('SELECT * FROM work_notes WHERE workId=? ORDER BY updatedAt DESC').all(workId) as unknown as Row[];
    const deleted = rows.find(row => row.expiresAt !== null);
    const notes = rows.filter(row => row.expiresAt === null).map(unpack);
    await this.place(workId, notes);
    notes.sort((a, b) => {
      const x = a.placement ?? a, y = b.placement ?? b;
      return x.page - y.page || x.rect[1] - y.rect[1] || x.rect[0] - y.rect[0] || a.createdAt - b.createdAt || a.id.localeCompare(b.id);
    });
    return { notes, undo: deleted ? { id: deleted.id, updatedAt: deleted.updatedAt, expiresAt: deleted.expiresAt! } : undefined };
  }

  /** Search, evidence and the reader use identical attachment and relocation rules. */
  async place(workId: string, notes: LibraryNote[]) {
    const selected = this.library.selectedPdf(workId), hash = selected?.hash, attachment = selected?.attachment;
    // Attachment identity survives even when the source file is gone.
    const attachments = new Map(this.db.prepare(`SELECT n.noteId,n.library || '/' || n.attachment AS attachment
      FROM work_notes w JOIN zotero_notes n ON n.noteId=w.id WHERE w.workId=?`).all(workId).map(r => [r.noteId, r.attachment]));
    const quoted = notes.filter(note => {
      const other = note.zotero && selected?.pdf.source === 'zotero' && (!attachment || attachments.get(note.id) !== attachment);
      if (!other && note.pdfHash === hash) return false;
      note.placement = null;
      return !other && (!note.zotero || attachment) && note.quote.trim() && note.kind !== 'sticky';
    });
    if (hash && quoted.length) {
      const file = this.library.file(hash);
      // An unreadable replacement must never hide comments or the old quote.
      const result = file && await this.reader.readingNotes(file, quoted.map(note => note.quote)).catch(() => null);
      const current = result && this.library.works.resolve(workId) === workId && this.library.selectedPdf(workId);
      if (result && current && current.hash === hash && current.attachment === attachment) {
        result.placements.forEach((place, i) => {
          if (place && validRect(place.rect) && place.rects?.every(validRect)) quoted[i].placement = { ...place, pdfHash: hash };
        });
      }
    }
  }

  /** Where the note is on this PDF, if its work still opens it. */
  async locate(id: string, hash: string) {
    const row = this.row(id);
    if (!row || row.expiresAt !== null) return;
    const note = unpack(row);
    await this.place(note.workId, [note]);
    return this.library.selectedPdf(note.workId)?.hash === hash ? location(note, hash) : undefined;
  }

  async annotated(work: string, hash: string) {
    const file = this.file(work, hash), attachment = () => this.library.selectedPdf(this.canonical(work))?.attachment, previous = attachment();
    const { notes } = await this.list(work);
    const bytes = await readFile(file).catch(() => { throw unlinked(); });
    if (this.file(work, hash) !== file || attachment() !== previous || digest(bytes) !== hash) throw unlinked();
    const placed = notes.flatMap((note): ExportNote[] => {
      const position = location(note, hash);
      if (!position) return [];
      return [{ id: note.id, page: position.page, rect: position.rect, rects: note.kind === 'note' ? position.rects : undefined,
        kind: note.kind === 'sticky' ? 'point' : undefined, group: note.group, comment: note.comment }];
    });
    const { annotatePdf } = await import('./annotated-pdf.ts');
    return Buffer.from(await annotatePdf(bytes, placed));
  }
}

export function registerLibraryNoteRoutes(app: FastifyInstance, library: () => Library) {
  type Work = { workId: string };
  type Note = { Params: Work & { noteId: string }; Querystring: { updatedAt: string } };
  const base = '/api/library/works/:workId', notes = base + '/notes', item = notes + '/:noteId';
  app.get<{ Params: Work }>(notes, request => library().notes.list(request.params.workId));
  app.post<{ Params: Work; Querystring: { requestId: string }; Body: LibraryNoteAdd }>(notes, request =>
    library().notes.add(request.params.workId, request.query.requestId, request.body));
  app.patch<Note & { Body: LibraryNoteEdit }>(item, async ({ params, query, body }) =>
    library().notes.change(params.workId, params.noteId, query.updatedAt, 'edit', body));
  app.delete<Note>(item, async ({ params, query }) => library().notes.change(params.workId, params.noteId, query.updatedAt, 'delete'));
  app.post<Note>(item + '/restore', async ({ params, query }) => library().notes.change(params.workId, params.noteId, query.updatedAt, 'restore'));
  app.get<{ Params: Work & { hash: string } }>(base + '/pdfs/:hash/annotated', async (request, reply) => {
    const { workId, hash } = request.params;
    const bytes = await library().notes.annotated(workId, hash);
    return reply.type('application/pdf').header('Content-Disposition', 'attachment; filename="annotated.pdf"')
      .header('Cache-Control', 'private, no-store').send(bytes);
  });
}
