import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { parentPort, workerData } from 'node:worker_threads';
import { normalizePdf, pdfText } from './evidence-marks.ts';
import { extractor, validText } from './library-text.ts';
import type { ReviewLine } from './ai-review.ts';
import type { LibraryNote } from '../shared.ts';
import type { Hit, SearchRequest, SearchResponse, SupportPage } from './library-search.ts';

const port = parentPort!, file = path.join(workerData, 'search.sqlite');
const library = new DatabaseSync(path.join(workerData, 'library.sqlite'), { readOnly: true });
interface Sources {
  links: { workId: string; hash: string }[];
  notes: { workId: string; id: string; updatedAt: number; data: string }[];
}
let db: DatabaseSync, sources: Sources | undefined, version = -1;
let generation = randomUUID(), pending = new Set<string>(), total = 0, reading: string | undefined;
const indexing = () => pending.size ? { done: total - pending.size, total } : null;

// unicode61 treats a whole Chinese sentence as one word. Index individual
// CJK characters and ask for adjacent positions, even for two-character words.
// Only generated, quoted tokens ever reach MATCH.
const tokens = (text: string) => Array.from(text.matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])[\p{L}\p{N}])+|\p{Extended_Pictographic}/gu),
  match => ({ word: /\p{Extended_Pictographic}/u.test(match[0]) ? 'emoji' + match[0].codePointAt(0) : match[0], at: match.index, end: match.index + match[0].length }));
const words = (text: string) => tokens(text).map(token => token.word).join(' ');
const phrase = (text: string) => '"' + text + '"';
const noteDoc = (id: string) => 'note:' + id;

function open() {
  db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON');
  if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw new Error('Damaged library index.');
  db.exec('CREATE TABLE IF NOT EXISTS docs(doc TEXT PRIMARY KEY, revision INTEGER);'
    + 'CREATE TABLE IF NOT EXISTS pages(id INTEGER PRIMARY KEY, doc TEXT, literal TEXT, data TEXT);'
    + 'CREATE INDEX IF NOT EXISTS by_doc ON pages(doc);'
    + "CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(body,content='',contentless_delete=1);"
    + 'CREATE TEMP TABLE owners(doc TEXT, workId TEXT, PRIMARY KEY(doc,workId)) WITHOUT ROWID;');
  sources = undefined;
  refresh();
}
function rebuild() {
  db?.close();
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(file + suffix, { force: true });
  open();
}
function refresh() {
  const next = Number(library.prepare('PRAGMA data_version').get()!.data_version);
  if (sources && next === version) return;
  // Take one consistent read, and release the WAL before tokenizing anything.
  library.exec('BEGIN');
  let current: Sources;
  try {
    current = {
      links: library.prepare('SELECT DISTINCT workId,hash FROM work_pdfs WHERE workId IN (SELECT id FROM works WHERE trashedAt IS NULL)').all() as unknown as Sources['links'],
      notes: library.prepare(`SELECT workId,id,updatedAt,data FROM work_notes WHERE expiresAt IS NULL
        AND workId IN (SELECT id FROM works WHERE trashedAt IS NULL)`).all() as unknown as Sources['notes'],
    };
  } finally { library.exec('COMMIT'); }
  if (!isDeepStrictEqual(sources, current)) reconcile(current);
  sources = current;
  version = next;
}

function transaction(run: () => void) {
  db.exec('BEGIN IMMEDIATE');
  try { run(); db.exec('COMMIT'); }
  catch (cause) { db.exec('ROLLBACK'); throw cause; }
  generation = randomUUID();
}
function add(doc: string, literal: string, data: unknown, text = literal) {
  const row = db.prepare('INSERT INTO pages(doc,literal,data) VALUES (?,?,?)').run(doc, literal, JSON.stringify(data));
  db.prepare('INSERT INTO search(rowid,body) VALUES (?,?)').run(row.lastInsertRowid, words(text));
}
function reconcile(sources: Sources) {
  const hashes = new Set(sources.links.map(row => row.hash));
  const revisions = new Map<string, number>([...hashes].map(hash => [hash, 0]));
  for (const note of sources.notes) revisions.set(noteDoc(note.id), note.updatedAt);
  transaction(() => {
    const existing = db.prepare('SELECT doc,revision FROM docs').all();
    db.exec('DELETE FROM owners');
    const link = db.prepare('INSERT INTO owners VALUES (?,?)');
    for (const { hash, workId } of sources.links) link.run(hash, workId);
    for (const { id, workId } of sources.notes) link.run(noteDoc(id), workId);
    for (const row of existing) {
      const doc = String(row.doc);
      if (revisions.get(doc) === row.revision || (hashes.has(doc) && row.revision === extractor)) { revisions.delete(doc); continue; }
      db.prepare('DELETE FROM search WHERE rowid IN (SELECT id FROM pages WHERE doc=?)').run(doc);
      db.prepare('DELETE FROM pages WHERE doc=?').run(doc);
      db.prepare('DELETE FROM docs WHERE doc=?').run(doc);
    }
    for (const { id, data, updatedAt } of sources.notes) {
      const doc = noteDoc(id);
      if (!revisions.has(doc)) continue;
      const note = JSON.parse(data) as LibraryNote;
      db.prepare('INSERT INTO docs VALUES (?,?)').run(doc, updatedAt);
      add(doc, normalizePdf(note.quote + '\n' + note.comment), { ...note, id, updatedAt });
    }
  });
  total = hashes.size;
  pending = new Set([...hashes].filter(hash => revisions.has(hash)));
  schedule();
}

// Read the existing cache directly here, avoiding a large structured clone
// and JSON decoding on the server. Missing snapshots go through Library.text.
let scheduled = false;
function schedule() {
  if (scheduled || reading || !pending.size) return;
  scheduled = true;
  setImmediate(() => { scheduled = false; indexNext(); });
}
function indexNext(ready?: string) {
  const hash = ready ?? pending.values().next().value;
  if (!hash || !pending.has(hash)) { schedule(); return; }
  let pages: { lines: ReviewLine[]; literal: string; text: string }[] | undefined;
  let repair = false;
  try {
    const file = fs.readFileSync(path.join(workerData, 'text', hash + '.json'), 'utf8');
    repair = true;
    const snapshot = JSON.parse(file);
    if (validText(snapshot)) {
      pages = pdfText(snapshot, normalizePdf).pages.flatMap(page => {
        if (!page?.text) return [];
        const lines = page.lines.map(i => snapshot.lines[i]);
        return [{ lines, literal: lines.map(line => normalizePdf(line.text)).join(' '), text: page.text }];
      });
    }
  } catch { /* Missing or unreadable snapshot. Try the extractor once. */ }
  if (!ready && !pages) { reading = hash; port.postMessage({ read: hash, repair }); return; }
  try {
    transaction(() => {
      // Another process may have indexed this hash while we read its PDF.
      if (db.prepare('SELECT 1 FROM docs WHERE doc=?').get(hash)) return;
      db.prepare('INSERT INTO docs VALUES (?,?)').run(hash, pages?.length ? 0 : extractor);
      for (const page of pages ?? []) add(hash, page.literal, page.lines, page.text);
    });
  } catch (error) {
    if (!corrupt(error)) throw error;
    rebuild();
    return;
  }
  pending.delete(hash);
  schedule();
}

function phraseIndex(haystack: string, part: string) {
  const at = haystack.indexOf(' ' + part + ' ');
  return at < 0 ? -1 : haystack.slice(0, at).split(' ').length - 1;
}

function passage(lines: ReviewLine[], parts: string[]) {
  const page = pdfText({ key: '', lines }, normalizePdf).pages[lines[0].page], list = tokens(page.text);
  const haystack = ' ' + list.map(token => token.word).join(' ') + ' ';
  const selected = new Set<number>();
  for (const part of parts) {
    const first = phraseIndex(haystack, part);
    if (first < 0) continue;
    const start = list[first].at, end = list[first + part.split(' ').length - 1].end;
    const from = page.starts.findLastIndex(pos => pos <= start), to = page.starts.findLastIndex(pos => pos < end);
    for (let i = from; i <= to; i++) selected.add(i);
  }
  const indices = [...selected].sort((a, b) => a - b);
  if (!indices.length) return;
  const from = indices[0], to = indices.at(-1)!;
  const text = lines.slice(Math.max(0, from - 1), to + 2).map(line => line.text).join('\n');
  return { text, page: lines[from].page + 1, start: lines[from].id, end: lines[to].id,
    marks: indices.map(i => ({ page: lines[i].page + 1, rect: lines[i].rect })) };
}

// Keep the original spelling and line breaks. Token offsets point into the
// original strings even when normalization changes their length.
function excerpt(text: string, parts: string[], budget: number) {
  const list = tokens(text);
  const haystack = ' ' + list.map(token => normalizePdf(token.word)).join(' ') + ' ';
  const at = list[phraseIndex(haystack, parts[0])]?.at ?? 0;
  let length = budget;
  for (;;) {
    const start = Math.max(0, Math.min(text.length - length, at - Math.floor(length / 3)));
    const value = (start ? '…' : '') + text.slice(start, start + length) + (start + length < text.length ? '…' : '');
    const size = JSON.stringify(value).length;
    if (size <= budget) return value;
    length = Math.floor(length * (budget - 4) / size);
  }
}

function find({ query, scope }: Extract<SearchRequest, { type: 'find' }>): SearchResponse {
  const { cursor, ...filter } = query;
  const token = createHash('sha256').update(JSON.stringify([generation, filter, scope])).digest('hex').slice(0, 24);
  const [prefix, offset, extra] = cursor?.split(':') ?? [token, '0'];
  if (prefix !== token || extra !== undefined || !/^\d+$/.test(offset) || !Number.isSafeInteger(Number(offset))) {
    throw Object.assign(new Error('The library changed. Search again.'), { statusCode: 409, code: 'LIBRARY_CURSOR_EXPIRED' });
  }
  const hits: Hit[] = [], progress = indexing();
  const parts = [...new Set((normalizePdf(query.q).match(/"[^"]+"|[^\s"]+/g) ?? []).map(words).filter(Boolean))];
  if (!parts.length || (scope && !scope.length)) return { hits, indexing: progress, nextCursor: null };
  const params: (string | number)[] = [parts.map(phrase).join(' AND ')];
  let where = '';
  if (scope) { where += ' AND workId IN (SELECT value FROM json_each(?))'; params.push(JSON.stringify(scope)); }
  if (query.workId) { where += ' AND workId=?'; params.push(query.workId); }
  const rows = db.prepare('SELECT pages.id,doc,workId FROM search JOIN pages ON pages.id=search.rowid JOIN owners USING(doc)'
    + ' WHERE search MATCH ?' + where + ' ORDER BY rank LIMIT -1 OFFSET ?').iterate(...params, Number(offset));
  const data = db.prepare('SELECT data FROM pages WHERE id=?');
  let nextCursor: string | null = null, size = 0, index = Number(offset);
  for (const row of rows) {
    const workId = String(row.workId), doc = String(row.doc);
    const value = JSON.parse(String(data.get(row.id)!.data));
    let hit: Hit;
    if (doc.startsWith('note:')) {
      const note = value as LibraryNote, page = note.page + 1;
      hit = { workId, hash: note.pdfHash, page, noteId: note.id, revision: note.updatedAt, text: [note.quote, note.comment].filter(Boolean).join('\n'),
        marks: (note.rects?.length ? note.rects : [note.rect]).map(rect => ({ page, rect })) };
    } else {
      const match = passage(value, parts);
      if (!match) { index++; continue; }
      hit = { workId, hash: doc, ...match };
    }
    if (query.agent) {
      hit.resume = token + ':' + index;
      hit.marks = [];
    }
    const budget = query.agent ? 4800 : 48000;
    if (JSON.stringify(hit.text).length > budget) {
      hit.text = excerpt(hit.text, parts, budget);
      hit.excerpt = true;
    }
    size += JSON.stringify(hit).length;
    if (hits.length && (size > (query.agent ? 9000 : 60000) || hits.length >= (query.agent ? 20 : 50))) { nextCursor = token + ':' + index; break; }
    hits.push(hit);
    index++;
  }
  return { hits, nextCursor, indexing: progress };
}

function run(request: SearchRequest) {
  if (request.type === 'refresh') return indexing();
  if (request.type === 'find') return find(request);
  if (request.type === 'literal') {
    const done = new Set(db.prepare('SELECT doc FROM docs WHERE revision=0').all().map(row => String(row.doc)));
    const matches = new Set(db.prepare('SELECT DISTINCT doc FROM pages WHERE doc IN (SELECT value FROM json_each(?)) AND instr(literal,?)')
      .all(JSON.stringify(request.hashes), normalizePdf(request.q)).map(row => String(row.doc)));
    return request.hashes.filter(hash => !done.has(hash) || matches.has(hash));
  }
  if (request.type === 'suggest') {
    const wanted = request.words.map(words).filter(Boolean);
    if (!wanted.length) return [];
    return db.prepare("SELECT doc,workId,data FROM search JOIN pages ON pages.id=search.rowid JOIN owners USING(doc) WHERE search MATCH ? AND doc NOT LIKE 'note:%'"
      + ' AND doc NOT IN (SELECT value FROM json_each(?)) ORDER BY rank LIMIT 12')
      .all(wanted.map(phrase).join(' OR '), JSON.stringify(request.exclude))
      .map(row => ({ workId: String(row.workId), hash: String(row.doc), lines: JSON.parse(String(row.data)) } satisfies SupportPage));
  }
}

const corrupt = (error: unknown) => [11, 26].includes((error as { errcode: number }).errcode) || (error as Error).message === 'Damaged library index.';
port.on('message', ({ id, request, ready }) => {
  if (ready) { reading = undefined; indexNext(ready); return; }
  try {
    let result;
    try {
      if (!db || !fs.existsSync(file)) { db?.close(); open(); }
      else refresh();
      result = run(request);
    } catch (error) {
      if (!corrupt(error)) throw error;
      rebuild();
      result = run(request);
    }
    port.postMessage({ id, result });
  } catch (cause) {
    const { message, code, statusCode } = cause as Error & { code?: string; statusCode?: number };
    port.postMessage({ id, error: { message, code, statusCode } });
  }
});
