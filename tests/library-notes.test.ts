import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import Fastify from 'fastify';
import { degrees, PDFDocument } from 'pdf-lib';
import { extractPdfAnnotations } from '../src/server/annotated-pdf.ts';
import { Library, type LibraryInput } from '../src/server/library.ts';
import { registerLibraryNoteRoutes } from '../src/server/library-notes.ts';
import type { LibraryNote, LibraryNoteAdd, LibraryNotes } from '../src/shared.ts';

const input: LibraryInput = { id: 'refs.bib#a', key: 'a', type: 'article', fields: { doi: '10.1234/abc' } };
const quote = 'Unique evidence from a controlled trial';
const rect: LibraryNote['rect'] = [0.1, 0.22, 0.35, 0.25];

async function pdf(lines: string[], rotate = false) {
  const pdf = await PDFDocument.create();
  lines.forEach((text, i) => {
    const page = pdf.addPage([600, 800]);
    page.setCropBox(20, 30, 560, 720);
    if (rotate) page.setRotation(degrees(i * 90));
    if (text) page.drawText(text, { x: 60, y: 510, size: 12 });
    else page.drawRectangle({ x: 60, y: 310, width: 200, height: 50 });
  });
  return Buffer.from(await pdf.save());
}

async function fixture(t: TestContext, bytes = pdf([quote])) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-reading-'));
  let now = 1000, library!: Library;
  const open = () => {
    library?.stop();
    return library = new Library(dir, { now: () => now, findZotero: () => null, snapshots: { run: async () => { throw new Error('no text'); } } });
  };
  const app = Fastify();
  registerLibraryNoteRoutes(app, () => library);
  t.after(async () => { await app.close(); library.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const [work] = open().works.ingest([input], { kind: 'bibliography', projectId: 'paper' });
  const attach = async (file: Buffer, entry = input) => {
    const { hash } = await library.add(file, [entry], entry.id);
    await library.text(hash!);
    return hash!;
  };
  const pdfHash = await attach(await bytes);
  const url = '/api/library/works/' + work;
  const notes = url + '/notes';
  const body: LibraryNoteAdd = { pdfHash, page: 0, kind: 'note', quote, rect, rects: [rect], comment: 'Initial', group: 'green' };
  const create = (payload: object = body, id = randomUUID(), at = notes) => app.inject({ method: 'POST', url: at + '?requestId=' + id, payload });
  const list = async (at = notes) => (await app.inject(at)).json<LibraryNotes>();
  return { dir, open, library, work, app, attach, create, list, url, notes, body, advance: () => { now += 65_000; } };
}

test('work-scoped retries, revision conflicts, undo after restart and expiry, and work deletion', async t => {
  const { app, work, notes, body, create, list, open, advance, dir } = await fixture(t);
  const id = randomUUID();
  const [first, retry] = await Promise.all([create(body, id), create(body, id)]);
  assert.equal(first.statusCode, 200, first.body);
  assert.deepEqual(first.json(), retry.json());
  const note = first.json<LibraryNote>();
  assert.equal((await list()).notes.length, 1);
  const item = notes + '/' + note.id, original = item + '?updatedAt=' + note.updatedAt;
  const patch = (url: string, payload: object) => app.inject({ method: 'PATCH', url, payload });
  const updated = (await patch(original, { comment: 'Revised', group: null })).json<LibraryNote>();
  assert.ok(updated.updatedAt > note.updatedAt);
  assert.equal(updated.group, undefined);
  assert.equal((await patch(original, { comment: 'Stale' })).statusCode, 409);
  assert.equal((await app.inject({ method: 'DELETE', url: original })).statusCode, 409);
  assert.deepEqual((await create(body, id)).json(), updated);
  assert.equal((await create({ ...body, comment: 'different' }, id)).statusCode, 409);
  const remove = (revision: number) => app.inject({ method: 'DELETE', url: item + '?updatedAt=' + revision });
  const restore = (revision: number) => app.inject({ method: 'POST', url: item + '/restore?updatedAt=' + revision });
  const deleted = (await remove(updated.updatedAt)).json();
  open();
  assert.deepEqual(await list(), { notes: [], undo: deleted });
  const restored = (await restore(deleted.updatedAt)).json<LibraryNote>();
  assert.equal(restored.comment, 'Revised');
  const expired = (await remove(restored.updatedAt)).json();
  advance();
  assert.equal((await restore(expired.updatedAt)).statusCode, 404);
  assert.deepEqual(await list(), { notes: [] });
  assert.equal((await create()).statusCode, 200);
  open().works.delete(work, { papers: new Map(), cited: new Map(), unavailable: [] });
  assert.equal((await app.inject(notes)).statusCode, 404);
  const db = new DatabaseSync(path.join(dir, 'library.sqlite'), { readOnly: true });
  try { assert.equal(db.prepare('SELECT * FROM work_notes').all().length, 0); } finally { db.close(); }
});

test('a window that has not seen a reading note change cannot delete the work', async t => {
  const { library, app, work, notes, body, create, list } = await fixture(t);
  const papers = { papers: new Map(), cited: new Map(), unavailable: [] };
  const revision = () => library.works.get(work, papers).updatedAt;
  let seen = revision();
  const stale = async (change: ReturnType<typeof create>) => {
    const response = await change;
    assert.equal(response.statusCode, 200, response.body);
    assert.throws(() => library.works.delete(work, papers, false, seen), { code: 'WORK_CHANGED' });
    seen = revision();
    return response.json<LibraryNote>();
  };
  const id = randomUUID(), at = (note: LibraryNote, action = '') => notes + '/' + id + action + '?updatedAt=' + note.updatedAt;
  let note = await stale(create(body, id));
  note = await stale(app.inject({ method: 'PATCH', url: at(note), payload: { comment: 'Edited elsewhere' } }));
  const deleted = await stale(app.inject({ method: 'DELETE', url: at(note) }));
  assert.equal(library.works.get(work, papers).notes, 0, 'a note in its undo window is no longer live');
  await stale(app.inject({ method: 'POST', url: at(deleted, '/restore') }));
  assert.equal(library.works.get(work, papers).notes, 1);
  // Repeating a request that already succeeded, or a refused one, changes nothing.
  assert.equal((await create(body, id)).statusCode, 200);
  assert.equal((await app.inject({ method: 'DELETE', url: at(note) })).statusCode, 409);
  assert.equal(revision(), seen);
  assert.equal((await list()).notes[0].comment, 'Edited elsewhere');
  assert.deepEqual(library.works.delete(work, papers, false, seen), { id: work });
});

test('merge moves live and deleted notes, including old-id requests after losing the paper and PDF', async t => {
  const { library, app, work, notes, body, attach, open, create, list, advance } = await fixture(t);
  advance();
  const other = { ...input, fields: { arxiv: '2301.12345' } };
  const [retired] = library.works.ingest([other]);
  assert.notEqual(retired, work);
  const old = notes.replace(work, retired), pdfHash = await attach(await pdf(['Other version']), other);
  const live = (await create({ ...body, pdfHash }, randomUUID(), old)).json<LibraryNote>();
  const deleted = (await create({ ...body, pdfHash }, randomUUID(), old)).json<LibraryNote>();
  const del = (await app.inject({ method: 'DELETE', url: old + '/' + deleted.id + '?updatedAt=' + deleted.updatedAt })).json();
  assert.equal((await app.inject({ method: 'PATCH', url: notes + '/' + live.id + '?updatedAt=' + live.updatedAt, payload: { comment: 'wrong work' } })).statusCode, 404);
  assert.deepEqual(library.works.ingest([{ ...input, fields: { ...input.fields, ...other.fields } }]), [work]);
  assert.equal((await list(old)).notes[0].workId, work);
  assert.equal((await app.inject({ method: 'POST', url: old + '/' + deleted.id + '/restore?updatedAt=' + del.updatedAt })).statusCode, 200);
  fs.unlinkSync(library.file(pdfHash)!);
  fs.unlinkSync(library.file(body.pdfHash)!);
  assert.equal(library.works.pdf(work), null);
  open();
  assert.deepEqual(await list(old), await list());
  assert.deepEqual((await list()).notes.map(n => [n.workId, n.comment, n.placement]), Array(2).fill([work, 'Initial', null]));
  assert.equal((await create()).statusCode, 409);
});

for (const source of ['author', 'open-access']) {
  test('correcting or clearing a DOI preserves notes and tags and respects the ' + source + ' PDF source', async t => {
    for (const doi of ['10.1234/corrected', null]) {
      const { library, body, work, create, list, notes, open, dir } = await fixture(t);
      if (source !== 'author') {
        const db = new DatabaseSync(path.join(dir, 'library.sqlite'));
        db.prepare('UPDATE link_sources SET source=? WHERE hash=?').run(source, body.pdfHash);
        db.close();
      }
      const note = (await create()).json<LibraryNote>();
      library.works.edit(work, { doi, tags: ['Methods'] });
      const [released] = library.works.ingest([input], { kind: 'bibliography', projectId: 'paper' });
      assert.notEqual(released, work);
      const { works } = open();
      const author = source === 'author';
      assert.equal(works.pdf(released)?.hash, author ? undefined : body.pdfHash);
      const corrected = works.get(work, { papers: new Map(), cited: new Map(), unavailable: [] });
      assert.equal(corrected.pdf?.hash, author ? body.pdfHash : undefined);
      assert.equal(corrected.doi, doi);
      assert.deepEqual(corrected.tags, ['Methods']);
      assert.deepEqual(await list(notes.replace(work, released)), { notes: [] });
      assert.deepEqual((await list()).notes, [author ? note : { ...note, placement: null }]);
      assert.equal((await create()).statusCode, author ? 200 : 409);
    }
  });
}

test("Not this work unlinks the scan but keeps the author's original PDF and its notes after replacement", async t => {
  const { library, create, attach, body, work, list, open } = await fixture(t);
  const original = fs.readFileSync(library.file(body.pdfHash)!);
  assert.equal((await create()).statusCode, 200);
  library.remove(input);
  assert.equal(library.works.pdf(work), null);
  await attach(await pdf(['A different edition']));
  assert.equal((await list()).notes[0].pdfHash, body.pdfHash);
  const reopened = open();
  assert.ok(reopened.file(body.pdfHash));
  assert.deepEqual(fs.readFileSync(reopened.file(body.pdfHash)!), original);
});

test('replacement finds unique multi-line quotes only and restores the original anchor on reattachment', async t => {
  const { create, body, list, attach, app, url, library } = await fixture(t);
  const original = fs.readFileSync(library.file(body.pdfHash)!);
  for (const text of [quote, 'Repeated', 'Missing']) await create({ ...body, quote: text });
  await create({ ...body, rects: [], kind: 'region', quote: '' });
  const hash = await attach(await pdf(['Repeated', 'Repeated', 'Unique evidence\nfrom a controlled trial']));
  assert.ok(library.file(body.pdfHash));
  assert.deepEqual(fs.readFileSync(library.file(body.pdfHash)!), original);
  const notes = (await list()).notes;
  assert.equal(notes.length, 4);
  const matched = notes.find(n => n.quote === quote)!;
  assert.deepEqual(matched.rect, rect);
  assert.equal(matched.pdfHash, body.pdfHash);
  assert.equal(matched.placement?.page, 2);
  assert.equal(matched.placement?.rects?.length, 2);
  assert.equal(matched.placement?.pdfHash, hash);
  assert.equal(notes.filter(n => n.placement === null).length, 3);
  const annotated = (hash: string) => app.inject(url + '/pdfs/' + hash + '/annotated');
  assert.equal((await annotated(body.pdfHash)).statusCode, 409);
  const extracted = await extractPdfAnnotations((await annotated(hash)).rawPayload);
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0].page, 2);
  assert.equal((await create()).statusCode, 409);
  assert.equal(await attach(original), body.pdfHash);
  const restored = await list();
  assert.equal(restored.notes.length, 4);
  assert.ok(restored.notes.every(note => !('placement' in note) && note.pdfHash === body.pdfHash));
});

test('rejects invalid input, non-reading actions, unknown groups, out-of-page marks, and unlinked files', async t => {
  const { create, body, app, notes } = await fixture(t);
  for (const patch of [
    { kind: 'delete' }, { kind: 'magic' }, { stamp: 'Fix' }, { groupInstruction: 'Rewrite' }, { group: 'blue' }, { comment: 4 },
    { page: -1 }, { page: 0.5 }, { page: 1 }, { rect: [0, 0, 1] }, { rect: [0, 0, 1.2, 1] }, { rect: [0, 0.8, 1, 0.1] },
    { rects: [[0.5, 0.1, 0.5, 0.2]] }, { rects: [null] }, { rects: [[0, 0, 1, 1]] }, { quote: '' }, { kind: 'sticky', rects: [], group: undefined, comment: '  ' },
  ]) assert.equal((await create({ ...body, ...patch })).statusCode, 400, JSON.stringify(patch));
  assert.equal((await create({ ...body, pdfHash: 'a'.repeat(64) })).statusCode, 409);
  const note = (await create()).json<LibraryNote>();
  const url = notes + '/' + note.id;
  for (const payload of [{ pdfHash: body.pdfHash }, { group: 'indigo' }, { groupInstruction: 'Fix' }, {}, { comment: null }]) {
    assert.equal((await app.inject({ method: 'PATCH', url: url + '?updatedAt=' + note.updatedAt, payload })).statusCode, 400);
  }
  assert.equal((await app.inject({ method: 'DELETE', url })).statusCode, 400);
});

test('download round-trips highlights, regions and sticky notes on cropped pages in all four rotations without touching the file', async t => {
  const bytes = await pdf(['', '', '', ''], true);
  const { app, url, body, create, library } = await fixture(t, Promise.resolve(bytes));
  for (const page of [0, 1, 2, 3]) {
    for (const kind of ['note', 'region', 'sticky']) {
      const mark = { ...body, page, kind, group: kind === 'sticky' ? undefined : 'purple', rects: kind === 'note' ? [rect] : [] };
      const response = await create(mark);
      assert.equal(response.statusCode, 200, response.body);
    }
  }
  const response = await app.inject(url + '/pdfs/' + body.pdfHash + '/annotated');
  assert.equal(response.statusCode, 200);
  assert.match(String(response.headers['content-disposition']), /attachment/);
  const marks = await extractPdfAnnotations(response.rawPayload);
  assert.equal(marks.length, 12);
  for (const page of [0, 1, 2, 3]) {
    const here = marks.filter(n => n.page === page);
    for (const subtype of ['Square', 'Highlight', 'Text']) {
      const note = here.find(n => n.subtype === subtype)!;
      assert.equal(note.comment, body.comment);
      if (subtype !== 'Text') { assert.equal(note.group, 'purple'); assert.deepEqual(note.rect, rect); }
      else for (const i of [0, 1]) assert.ok(Math.abs((note.rect[i] + note.rect[i + 2]) - (rect[i] + rect[i + 2])) < 0.00001);
    }
  }
  assert.deepEqual(fs.readFileSync(library.file(body.pdfHash)!), bytes);
});
