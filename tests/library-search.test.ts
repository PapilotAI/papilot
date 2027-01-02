import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { PDFDocument } from 'pdf-lib';
import type { ReviewSnapshot } from '../src/server/ai-review.ts';
import { Library, type LibraryInput } from '../src/server/library.ts';
import type { LibraryPapers } from '../src/server/library-works.ts';
import type { LibraryNote } from '../src/shared.ts';

const rect: LibraryNote['rect'] = [0.2, 0.3, 0.7, 0.4];
const input = (key: string, fields = { doi: '10.1111/' + key }) => ({ id: key, type: 'article', key, fields } satisfies LibraryInput);
const current: LibraryPapers = { papers: new Map([['A', { id: 'A', name: 'First' }]]), cited: new Map(), unavailable: [] };

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-search-'));
  // An idle search worker lets the process exit. The server's socket keeps it running.
  const alive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(alive));
  let runs = 0;
  const failed = new Set<string>();
  const open = () => new Library(dir, { findZotero: () => null, snapshots: {
    async run(file, key = '') {
      runs++;
      if (failed.has(key)) throw new Error('Extractor failed');
      const body = fs.readFileSync(file, 'utf8').split('\n').slice(1).join('\n');
      if (body.startsWith('fail')) throw new Error('Unreadable PDF');
      if (body.startsWith('%')) throw new Error('Scanned PDF');
      const lines: ReviewSnapshot['lines'] = body.split('\f').flatMap((text, page) => text.split('\n').map((text, i) => ({
        id: 'p' + (page + 1) + '-l' + (i + 1), text, page, rect,
      })));
      return { key, lines };
    },
  } });
  let library = open();
  const close = async () => { await library.idle(); await library.search.stop(); library.stop(); };
  const restart = async (mode: 'corrupt' | 'delete' | 'retain') => {
    await close();
    const file = path.join(dir, 'search.sqlite');
    if (mode === 'corrupt') fs.writeFileSync(file, 'this is not SQLite');
    if (mode === 'delete') fs.rmSync(file);
    library = open();
  };
  t.after(async () => { await close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });
  const add = async (entry: LibraryInput, contents: string | Buffer) => {
    const { hash } = await library.add(typeof contents === 'string' ? Buffer.from('%PDF-1.4\n' + contents) : contents, [entry], entry.id);
    return { hash: hash!, id: library.works.match(entry)! };
  };
  const search = (q: string, cursor?: string, projectId?: string) => library.search.find({ q, cursor, projectId }, current);
  const ready = async () => {
    for (let i = 0; i < 500; i++) {
      if (!(await search('')).indexing) return;
      await setTimeout(10);
    }
    throw new Error('Indexing did not finish.');
  };
  return { add, restart, ready, search, open, failed, get library() { return library; }, get runs() { return runs; } };
}

test('malformed snapshots are rebuilt once and a bad extraction cannot starve healthy documents', async t => {
  const f = fixture(t);
  const bad = await f.add(input('bad'), 'Damaged document');
  const repaired = await f.add(input('repair'), 'Recoverable document');
  await f.add(input('healthy'), 'Healthy document');
  await f.library.idle();
  for (const { hash } of [bad, repaired]) {
    const file = path.join(f.library.dir, 'text', hash + '.json');
    const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
    snapshot.lines[0].text = null;
    fs.writeFileSync(file, JSON.stringify(snapshot));
  }
  f.failed.add(bad.hash);
  await f.restart('retain');
  await f.ready();
  assert.equal((await f.search('document')).matches.length, 2);
  assert.equal((await f.search('recoverable')).matches[0].workId, repaired.id);
  assert.equal(f.runs, 5);
  await f.restart('retain');
  await f.ready();
  assert.equal(f.runs, 5);
  await f.add(input('bad'), 'Replacement document');
  await f.ready();
  assert.equal((await f.search('document')).matches.length, 3);
});

test('another indexer can finish the same missing snapshot during extraction', async t => {
  const f = fixture(t), { hash } = await f.add(input('shared'), 'Simultaneous indexers');
  await f.library.idle();
  fs.rmSync(path.join(f.library.dir, 'text', hash + '.json'));
  let resume!: () => void, started!: () => void;
  const wait = new Promise<void>(resolve => { resume = resolve; });
  const reading = new Promise<void>(resolve => { started = resolve; });
  t.mock.method(f.library, 'text', async () => { started(); await wait; return null; });
  await f.search('indexers');
  await reading;
  const first = f.library.search['worker'];
  const second = f.open();
  try {
    await second.search.ready(AbortSignal.timeout(10000));
    resume();
    await f.ready();
    assert.equal((await f.search('indexers')).matches.length, 1);
    assert.equal(f.library.search['worker'] === first, true, 'the original worker should still serve queries');
  } finally { resume(); await second.search.stop(); second.stop(); }
});

test('ranked PDF passages preserve lines, fold accents and ligatures and find CJK phrases inside words', async t => {
  const f = fixture(t);
  const { id, hash } = await f.add(input('first'), 'An oﬃce CaFÉ inter-\nnational study.\f不同的搜索方法と図書館について 한국문학연구 🔎');
  await f.add(input('second'), 'One long report about an office and a distant cafe across a very large city.');
  await f.ready();
  const { matches } = await f.search('office cafe');
  assert.equal(matches[0].workId, id);
  assert.equal(matches.length, 2);
  const [hit] = (await f.search('"office café international"')).matches;
  assert.deepEqual([hit.pdfHash, hit.page, hit.marks], [hash, 1, [{ page: 1, rect }, { page: 1, rect }]]);
  assert.match(hit.text, /oﬃce CaFÉ inter-\nnational/);
  for (const term of ['搜索', '書館', '한국', '문학', '🔎']) {
    const response = await f.search(term);
    assert.deepEqual(response.matches.map(item => [item.workId, item.page]), [[id, 2]], term);
  }
  assert.deepEqual((await f.search('office', undefined, 'A')).matches, []);
  f.library.works.collect(id, 'A', true, current);
  assert.deepEqual((await f.search('office', undefined, 'A')).matches.map(item => item.workId), [id]);
  const manyWords = Array.from({ length: 2000 }, (_, i) => String(i).padStart(4, '0')).join(' ');
  for (const query of ['* OR (NEAR "text"', '"', 'token:abc NOT " ', 'x'.repeat(10_000), '搜索'.repeat(5000), manyWords]) {
    assert.deepEqual((await f.search(query)).matches, []);
  }
  assert.ok((await f.library.search.literal('ffic', [hash])).has(hash), 'paper search still matches inside words');
});

test('cursor pages do not repeat, an index change expires them, and missing or damaged indexes rebuild without reading PDFs again', async t => {
  const f = fixture(t);
  const pages = Array.from({ length: 60 }, (_, i) => 'Common item ' + i).join('\f');
  await f.add(input('first'), pages);
  for (const failure of ['retain', 'corrupt', 'delete'] as const) {
    await f.ready();
    const { matches, nextCursor } = await f.search('common');
    assert.ok(nextCursor);
    const rest = await f.search('common', nextCursor);
    assert.equal(new Set([...matches, ...rest.matches].map(item => item.page)).size, 60);
    assert.equal(rest.nextCursor, null);
    await f.restart(failure);
    await f.ready();
    assert.equal((await f.search('common')).matches.length, matches.length);
    await assert.rejects(f.search('common', nextCursor), { code: 'LIBRARY_CURSOR_EXPIRED' });
  }
  assert.equal(f.runs, 1);
  const { nextCursor } = await f.search('common');
  await f.add(input('second'), 'Another common item');
  await f.ready();
  await assert.rejects(f.search('common', nextCursor!), { statusCode: 409 });
});

test('a search in flight cannot return a replaced PDF, a retired work or a deleted work', async t => {
  const f = fixture(t);
  const entry = input('first'), { id } = await f.add(entry, 'Earlier content');
  await f.ready();
  const earlier = f.search('earlier');
  const adding = f.add(entry, 'Replacement content');
  assert.deepEqual((await earlier).matches, []);
  await adding;
  await f.ready();
  assert.equal((await f.search('replacement')).matches[0].workId, id);
  const preprint = { ...input('preprint'), fields: { eprint: '2101.12345', archiveprefix: 'arXiv' } };
  const { id: alias } = await f.add(preprint, 'Preprint content');
  await f.ready();
  const during = f.search('preprint');
  const [survivor] = f.library.works.ingest([{ ...entry, fields: { ...entry.fields, ...preprint.fields } }]);
  assert.equal(f.library.works.resolve(alias), survivor);
  assert.ok((await during).matches.every(item => item.workId === survivor));
  await f.ready();
  const deleting = f.search('content');
  f.library.works.delete(survivor, current);
  assert.deepEqual((await deleting).matches, []);
  assert.deepEqual((await f.search('content')).matches, []);
});

test('reading notes are indexed with live quotes, comments, marks and revisions, even on scans', async t => {
  const f = fixture(t);
  const doc = await PDFDocument.create();
  doc.addPage([600, 800]);
  const { id, hash } = await f.add(input('scan'), Buffer.from(await doc.save()));
  const note = await f.library.notes.add(id, randomUUID(), {
    pdfHash: hash, page: 0, rect, kind: 'note', quote: 'An original passage', comment: 'Early comment',
  });
  await f.ready();
  const hit = (await f.search('original')).matches[0];
  assert.deepEqual([hit.workId, hit.noteId, hit.text, hit.marks], [id, note.id, 'An original passage\nEarly comment', [{ page: 1, rect }]]);
  const pending = f.search('early');
  const updated = f.library.notes.change(id, note.id, String(note.updatedAt), 'edit', { comment: 'Later comment' });
  assert.deepEqual((await pending).matches, []);
  assert.deepEqual((await f.search('early')).matches, []);
  assert.equal((await f.search('later')).matches[0].noteId, note.id);
  const during = f.search('later');
  f.library.notes.change(id, note.id, String(updated.updatedAt), 'delete');
  assert.deepEqual((await during).matches, []);
  assert.deepEqual((await f.search('original')).matches, []);
});

test('textless and broken files finish once, and removing a PDF immediately hides its text', async t => {
  const f = fixture(t);
  await f.add(input('broken'), 'fail broken');
  await f.add(input('encrypted'), 'fail encrypted');
  await f.add(input('scan'), 'fail scan');
  const healthy = input('healthy');
  await f.add(healthy, 'Searchable');
  const start = await f.search('searchable');
  assert.equal(start.indexing?.total, 4);
  await f.ready();
  assert.equal((await f.search('searchable')).matches.length, 1);
  await f.restart('retain');
  await f.ready();
  assert.equal(f.runs, 4);
  const pending = f.search('searchable');
  f.library.remove(healthy);
  assert.deepEqual((await pending).matches, []);
  assert.deepEqual((await f.search('searchable')).matches, []);
});
