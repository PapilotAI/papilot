import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { degrees, PDFDocument } from 'pdf-lib';
import { identify, Library, type Fetch, type LibraryInput } from '../src/server/library.ts';
import { AccountStore, type WebLibrary } from '../src/server/zotero-web.ts';
import { emptyLibrary, zoteroRecord } from '../src/server/zotero.ts';
import { extractPdfAnnotations } from '../src/server/annotated-pdf.ts';
import { authorEvidence, type CitationChecks } from '../src/server/citations.ts';
import type { LibraryNote } from '../src/shared.ts';

const papers = { papers: new Map([['p', { id: 'p', name: 'Paper' }]]), cited: new Map(), unavailable: [] };
const input = (fields: Record<string, string>): LibraryInput => ({ id: 'a', key: 'a', type: 'article', fields });
const doi = '10.1234/123';
const own = 'users/7';
const position = JSON.stringify({ pageIndex: 0, rects: [[100, 200, 220, 260]] });
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const md5 = (bytes: Buffer) => createHash('md5').update(bytes).digest('hex');
async function pdf(text = 'Test quote', padding = 0) {
  const doc = await PDFDocument.create();
  if (padding) doc.context.register(doc.context.stream(new Uint8Array(padding)));
  for (const angle of [0, 90, 180, 270]) {
    const page = doc.addPage([600, 800]);
    page.setCropBox(40, 80, 400, 600);
    page.setRotation(degrees(angle));
    if (!angle) page.drawText(text, { x: 130, y: 210, size: 10 });
  }
  return Buffer.from(await doc.save());
}

function fixture(t: TestContext, fetch?: Fetch) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-zotero-import-'));
  const dataDir = path.join(root, 'source'), dir = path.join(root, 'shelf');
  const file = path.join(dataDir, 'storage', 'PDF1', 'paper.pdf');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(dir);
  const database = path.join(dataDir, 'zotero.sqlite');
  const db = new DatabaseSync(database);
  db.exec(`
    CREATE TABLE version(schema TEXT,version INTEGER);
    INSERT INTO version VALUES('userdata',133);
    CREATE TABLE settings(setting TEXT,key TEXT,value TEXT);
    INSERT INTO settings VALUES('account','userID','7'),('account','localUserKey','LOCAL123');
    CREATE TABLE libraries(libraryID INTEGER PRIMARY KEY,type TEXT,version INTEGER DEFAULT 0);
    INSERT INTO libraries(libraryID,type) VALUES(1,'user'),(2,'group');
    CREATE TABLE groups(libraryID INTEGER,groupID INTEGER,name TEXT);
    INSERT INTO groups VALUES(2,9,'Lab');
    CREATE TABLE itemTypes(itemTypeID INTEGER PRIMARY KEY,typeName TEXT);
    INSERT INTO itemTypes VALUES(1,'conferencePaper'),(2,'attachment'),(3,'annotation'),(4,'note');
    CREATE TABLE items(itemID INTEGER PRIMARY KEY,itemTypeID INTEGER,libraryID INTEGER,key TEXT);
    INSERT INTO items VALUES(1,1,1,'PAPER'),(2,2,1,'PDF1'),(3,3,1,'MARK'),(4,4,1,'NOTE'),(5,1,1,'GONE'),(6,1,2,'PAPER');
    CREATE TABLE deletedItems(itemID INTEGER PRIMARY KEY);
    INSERT INTO deletedItems VALUES(5);
    CREATE TABLE itemAttachments(itemID INTEGER PRIMARY KEY,parentItemID INTEGER,linkMode INTEGER,contentType TEXT,path TEXT);
    INSERT INTO itemAttachments VALUES(2,1,0,'application/pdf','storage:paper.pdf');
    CREATE TABLE itemAnnotations(itemID INTEGER PRIMARY KEY,parentItemID INTEGER,type INTEGER,text TEXT,comment TEXT,
      color TEXT,authorName TEXT,position TEXT,isExternal INTEGER);
    INSERT INTO itemAnnotations VALUES(3,2,1,'Test quote','Read','#ffd400',NULL,'${position}',0);
    CREATE TABLE groupItems(itemID INTEGER,createdByUserID INTEGER);
    CREATE TABLE users(userID INTEGER,name TEXT);
    CREATE TABLE fields(fieldID INTEGER PRIMARY KEY,fieldName TEXT);
    INSERT INTO fields VALUES(1,'title'),(2,'DOI'),(3,'date'),(4,'proceedingsTitle'),(5,'publicationTitle'),(6,'extra'),(7,'url');
    CREATE TABLE itemDataValues(valueID INTEGER PRIMARY KEY,value TEXT);
    INSERT INTO itemDataValues VALUES(1,'Sampling in practice'),(2,'${doi}'),(3,'2020-01-10'),(4,'The proceedings'),(5,'Group paper');
    CREATE TABLE itemData(itemID INTEGER,fieldID INTEGER,valueID INTEGER);
    INSERT INTO itemData VALUES(1,1,1),(1,2,2),(1,3,3),(1,4,4),(6,1,5);
    CREATE TABLE baseFieldMappings(itemTypeID INTEGER,fieldID INTEGER,baseFieldID INTEGER);
    INSERT INTO baseFieldMappings VALUES(1,4,5);
    CREATE TABLE itemCreators(itemID INTEGER,creatorID INTEGER,creatorTypeID INTEGER,orderIndex INTEGER);
    CREATE TABLE creatorTypes(creatorTypeID INTEGER,creatorType TEXT);
    CREATE TABLE creators(creatorID INTEGER,firstName TEXT,lastName TEXT,fieldMode INTEGER);
    INSERT INTO creatorTypes VALUES(1,'author');
    INSERT INTO creators VALUES(1,'','Science and Art',1),(2,'Grace','Hopper',0);
    INSERT INTO itemCreators VALUES(1,1,1,1),(1,2,1,0);
    CREATE TABLE itemTags(itemID INTEGER,tagID INTEGER,type INTEGER);
    CREATE TABLE tags(tagID INTEGER,name TEXT);
    INSERT INTO tags VALUES(1,'Manual'),(2,'Automatic');
    INSERT INTO itemTags VALUES(1,1,0),(1,2,1);
    CREATE TABLE collections(collectionID INTEGER PRIMARY KEY,libraryID INTEGER,key TEXT,parentCollectionID INTEGER,collectionName TEXT);
    CREATE TABLE deletedCollections(collectionID INTEGER PRIMARY KEY);
    CREATE TABLE collectionItems(collectionID INTEGER,itemID INTEGER);
    INSERT INTO collections VALUES(1,1,'A',NULL,'Methods'),(2,1,'B',1,'Sampling');
    INSERT INTO collectionItems VALUES(2,1);
  `);
  let library: Library, local = true, now = 123456;
  const open = () => {
    library?.stop();
    return library = new Library(dir, { snapshots: { async run() { throw new Error('no text'); } },
      findZotero: () => local ? { dataDir, base: null } : null, fetch: fetch ?? (async () => { throw new Error('unexpected request'); }),
      lookup: async () => [{ address: '93.184.215.14' }], sleep: async () => {}, now: () => now });
  };
  t.after(() => { library?.stop(); if (db.isOpen) db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const sync = async (libraries?: string[]) => {
    const initial = await library.zoteroSettings(false, libraries && { libraries });
    await library.idle();
    const status = (await library.zoteroSettings()).import!;
    assert.equal(status.problem, null, JSON.stringify(initial.import));
    assert.equal(status.running, null);
    return status;
  };
  const work = (key = 'PAPER', prefix = own) => library.works.get(library.works.zoteroOwner(prefix, key)!, papers);
  return { open, work, db, file, sync, dir, database, local: (on: boolean) => { local = on; }, advance: () => { now += 70000; } };
}

test('R6 a local highlight changes while the DOI is corrected and stale evidence stays invalid', async t => {
  const f = fixture(t), library = f.open(), bytes = await pdf();
  fs.writeFileSync(f.file, bytes);
  await f.sync([own]);
  const { id } = f.work(), [old] = (await library.notes.list(id)).notes;
  library.works.edit(id, { doi: '10.1234/corrected' });
  f.db.exec("UPDATE itemAnnotations SET comment='Revised' WHERE itemID=3");
  await f.sync();
  assert.equal((await library.notes.list(id)).notes[0].placement, null);
  library.works.edit(id, { doi });
  const checks = { get: () => undefined, set: () => {} } as unknown as CitationChecks;
  const position = await library.notes.locate(old.id, hash(bytes));
  assert.throws(() => authorEvidence(checks, [{ id: 's', sentence: 'A claim', keys: ['a'], file: 'main.tex', line: 1, section: null, findings: {} }],
    [input(f.work().fields)], library, { id: 's', key: 'a', noteId: old.id, noteUpdatedAt: old.updatedAt, pdfHash: hash(bytes), verdict: 'supported' }, position),
    /note changed/);
  const [revised] = (await library.notes.list(id)).notes;
  assert.equal(revised.id, old.id);
  assert.equal(revised.comment, 'Revised');
  assert.equal(revised.placement, undefined);
});

test('R6 a replacement account PDF still has its queued highlight when its DOI matches again', async t => {
  const api = account(await pdf()), f = fixture(t, api.fetch);
  f.local(false);
  const library = f.open();
  await library.connectZotero('KEY');
  await library.idle();
  await f.sync([own]);
  await lookup(library, doi);
  const { id } = f.work(), [old] = (await library.notes.list(id)).notes;
  library.works.edit(id, { doi: '10.1234/corrected' });
  api.state.bytes = await pdf('New edition');
  api.state.items[1].md5 = md5(api.state.bytes);
  api.state.items[2].annotationComment = 'New edition';
  api.state.items[2].annotationPosition = JSON.stringify({ pageIndex: 1, rects: [[100, 200, 220, 260]] });
  api.state.version++;
  library.syncZotero();
  await library.idle();
  assert.equal(f.work().pdf, null);
  library.works.edit(id, { doi });
  await lookup(library, doi);
  const [revised] = (await library.notes.list(id)).notes;
  assert.equal(revised.id, old.id);
  assert.equal(revised.comment, 'New edition');
  assert.equal(revised.pdfHash, hash(api.state.bytes));
  assert.equal(revised.placement, undefined);
  assert.equal((await library.zoteroSettings()).import!.last?.waiting, 0);
  const open = f.work();
  library.disconnectZotero();
  assert.equal(f.work().pdf, null);
  assert.ok(f.work().updatedAt > open.updatedAt);
});

test('R6 merging conflicting identifier owners places the imported highlight without another reading', async t => {
  const f = fixture(t), library = f.open(), eprint = '2203.01835';
  const [published, draft] = library.works.ingest([input({ doi, title: 'Published' }), input({ eprint, title: 'Draft' })]);
  f.db.exec("INSERT INTO itemDataValues VALUES(6,'arXiv:2203.01835'); INSERT INTO itemData VALUES(1,6,6)");
  fs.writeFileSync(f.file, await pdf());
  await f.sync([own]);
  assert.equal(f.work().id, published);
  assert.equal(f.work().pdf, null);
  const [note] = (await library.notes.list(published)).notes;
  assert.equal(note?.placement, null);
  const [merged] = library.works.ingest([input({ doi, eprint, title: 'Published' })]);
  assert.equal(library.works.resolve(draft), merged);
  assert.ok(f.work().pdf);
  const [placed] = (await library.notes.list(merged)).notes;
  assert.equal(placed.id, note.id);
  assert.equal(placed.placement, undefined);
});

test('R6 toggling Zotero PDFs advances affected revisions only when the setting changes', async t => {
  const f = fixture(t), library = f.open();
  fs.writeFileSync(f.file, await pdf());
  await f.sync([own]);
  await f.sync([]);
  const [other] = library.works.ingest([input({ doi: '10.1234/other' })]);
  const before = f.work(), unrelated = library.works.get(other, papers);
  library.setUseZotero(true);
  assert.equal(f.work().updatedAt, before.updatedAt);
  library.setUseZotero(false);
  const off = f.work();
  assert.equal(off.pdf, null);
  assert.ok(off.updatedAt > before.updatedAt);
  library.setUseZotero(false);
  assert.equal(f.work().updatedAt, off.updatedAt);
  library.setUseZotero(true);
  const restored = f.work();
  assert.equal(restored.pdf?.hash, before.pdf!.hash);
  assert.ok(restored.updatedAt > off.updatedAt);
  library.setUseZotero(true);
  assert.equal(f.work().updatedAt, restored.updatedAt);
  assert.equal(library.works.get(other, papers).updatedAt, unrelated.updatedAt);
  assert.throws(() => library.works.delete(off.id, papers, false, off.updatedAt), /changed in another window/);
});

test('R6 expired highlight undo no longer keeps a trashed work alive or recreates its note', async t => {
  const f = fixture(t), library = f.open();
  fs.writeFileSync(f.file, await pdf());
  await f.sync([own]);
  const { id } = f.work(), [note] = (await library.notes.list(id)).notes;
  library.notes.change(id, note.id, String(note.updatedAt), 'delete');
  f.advance();
  f.db.exec('INSERT INTO deletedItems VALUES(1)');
  await f.sync();
  assert.equal(library.works.resolve(id), undefined);
  f.db.exec('DELETE FROM deletedItems WHERE itemID=1');
  await f.sync();
  assert.equal((await library.notes.list(f.work().id)).notes.length, 0);
});

test('R5 correcting a DOI withdraws the attachment from the reader, search and evidence in the same transaction', async t => {
  const f = fixture(t), library = f.open(), bytes = await pdf();
  fs.writeFileSync(f.file, bytes);
  await f.sync([own]);
  const { id } = f.work(), corrected = '10.1234/corrected', digest = hash(bytes);
  assert.equal(library.works.matchPdf(digest), id);
  assert.equal((await library.notes.list(id)).notes[0].placement, undefined);
  library.works.edit(id, { doi: corrected });
  assert.equal(f.work().pdf, null);
  library.works.edit(id, { doi });
  assert.equal(f.work().pdf?.hash, digest);
  library.works.edit(id, { doi: corrected });
  const [original, revised] = library.works.ingest([input({ doi }), input({ doi: corrected })]);
  assert.notEqual(original, id);
  assert.equal(revised, id);
  assert.equal(library.works.pdf(revised), null);
  assert.equal(library.works.matchPdf(digest), undefined);
  assert.equal(library.search.list('p', papers).withPdf, 0);
  assert.equal(library.search.current(id, digest), undefined);
  assert.equal((await library.notes.list(id)).notes[0].placement, null);
  const reopened = f.open();
  assert.equal(reopened.works.pdf(revised), null);
});

test('R5 a corrected work cannot download an attachment from the old account item', async t => {
  const api = account(await pdf()), f = fixture(t, api.fetch);
  f.local(false);
  const library = f.open();
  await library.connectZotero('KEY');
  await library.idle();
  await f.sync([own]);
  const { id } = f.work(), corrected = '10.1234/other';
  library.works.edit(id, { doi: corrected });
  await lookup(library, corrected);
  assert.ok(!api.state.calls.some(url => url.endsWith('/file')));
  assert.equal(f.work().pdf, null);
  library.works.edit(id, { doi });
  await lookup(library, doi);
  assert.equal(f.work().pdf?.source, 'zotero');
});

test('R5 a correction while a download is in flight prevents registration on the changed work', async t => {
  const api = account(await pdf());
  const f = fixture(t, async url => {
    if (url.endsWith('/file')) library.works.edit(f.work().id, { doi: '10.1234/other' });
    return api.fetch(url);
  });
  f.local(false);
  const library = f.open();
  await library.connectZotero('KEY');
  await library.idle();
  await f.sync([own]);
  await lookup(library, doi);
  assert.equal(f.work().doi, '10.1234/other');
  assert.equal(f.work().pdf, null);
  assert.deepEqual(fs.readdirSync(path.join(f.dir, 'files')), []);
  assert.equal((await library.notes.list(f.work().id)).notes.length, 0);
});

test('R5 a newly claimed identifier changes another item’s eligibility and revision until released', async t => {
  const f = fixture(t), library = f.open();
  fs.writeFileSync(f.file, await pdf());
  const [id] = library.works.ingest([input({ title: 'Sampling in practice', author: 'Grace Hopper and {Science and Art}', year: '2020' })]);
  await f.sync([own]);
  const before = f.work();
  assert.equal(before.id, id);
  assert.ok(before.pdf);
  const [other] = library.works.ingest([input({ doi, title: 'A different paper' })]);
  assert.notEqual(other, id);
  assert.equal(f.work().pdf, null);
  const revised = f.work().updatedAt;
  assert.ok(revised > before.updatedAt);
  library.works.delete(other, papers);
  assert.equal(f.work().pdf?.hash, before.pdf.hash);
  assert.ok(f.work().updatedAt > revised);
});

test('R5 storage ahead of the catalog cannot attach bytes or place annotations and retries are bounded', async t => {
  const catalog = await pdf(), bytes = await pdf('Later edition'), api = account(bytes), f = fixture(t, api.fetch);
  api.state.items[1].md5 = md5(catalog);
  f.local(false);
  const library = f.open();
  await library.connectZotero('KEY');
  await library.idle();
  await f.sync([own]);
  const downloads = () => api.state.calls.filter(url => url.endsWith('/file')).length;
  await lookup(library, doi);
  assert.equal(f.work().pdf, null);
  assert.deepEqual(fs.readdirSync(path.join(f.dir, 'files')), []);
  assert.equal((await library.notes.list(f.work().id)).notes.length, 0);
  assert.ok(api.state.calls.slice(api.state.calls.findIndex(url => url.endsWith('/file')) + 1).some(url => url.includes('/items?')));
  await lookup(library, doi);
  assert.equal(downloads(), 1);
  f.advance();
  f.advance();
  await lookup(library, doi);
  assert.equal(downloads(), 2);
  assert.equal(f.work().pdf, null);
  api.state.items[1].md5 = md5(bytes);
  api.state.items[2].annotationComment = 'Updated';
  api.state.version++;
  await lookup(library, doi);
  assert.equal(downloads(), 3);
  assert.equal(f.work().pdf?.hash, hash(bytes));
  assert.equal((await library.notes.list(f.work().id)).notes[0].comment, 'Updated');
});

test('R5 an unchecked old download is verified before placing annotations', async t => {
  const bytes = await pdf(), wrong = await pdf('Another paper'), api = account(bytes), f = fixture(t, api.fetch);
  f.local(false);
  const library = f.open();
  await library.connectZotero('KEY');
  await library.idle();
  const url = 'https://api.zotero.org/users/7/items/PDF1/file', digest = hash(wrong);
  fs.writeFileSync(path.join(f.dir, 'files', digest + '.pdf'), wrong);
  const db = new DatabaseSync(path.join(f.dir, 'library.sqlite'));
  try {
    db.prepare('INSERT INTO pdfs VALUES(?,?)').run(digest, JSON.stringify({ source: 'zotero', remote: url,
      md5: md5(bytes), pages: 4, text: 'none', added: 1 }));
    db.prepare('INSERT INTO zotero_downloads VALUES(?,?,?)').run(url, md5(bytes), digest);
  } finally { db.close(); }
  await f.sync([own]);
  assert.equal(f.work().pdf, null);
  assert.equal((await library.notes.list(f.work().id)).notes.length, 0);
  await lookup(library, doi);
  assert.equal(f.work().pdf?.hash, hash(bytes));
  assert.equal((await library.notes.list(f.work().id)).notes.length, 1);
});

test('R5 a rejected account file can be replaced at the same URL', async t => {
  const first = await pdf(), next = await pdf('Second edition'), api = account(first), f = fixture(t, api.fetch);
  f.local(false);
  const library = f.open();
  await library.connectZotero('KEY');
  await library.idle();
  await f.sync([own]);
  await lookup(library, doi);
  library.remove(input({ doi }));
  api.state.items[1].md5 = md5(next);
  api.state.bytes = next;
  api.state.version++;
  await lookup(library, doi);
  assert.equal(f.work().pdf?.hash, hash(next));
});

test('R7 replacing a download at the same URL advances the work that loses it', async t => {
  const first = await pdf(), next = await pdf('Another paper'), api = account(first), f = fixture(t, api.fetch);
  f.local(false);
  const library = f.open(), other = '10.1234/other';
  await library.connectZotero('KEY');
  await library.idle();
  await f.sync([own]);
  await lookup(library, doi);
  await f.sync([]);
  const before = f.work();
  assert.equal(before.pdf?.hash, hash(first));
  api.state.items.push({ ...api.state.items[0], key: 'OTHER', title: 'Another paper', DOI: other });
  Object.assign(api.state.items[1], { parentItem: 'OTHER', md5: md5(next) });
  api.state.bytes = next;
  api.state.version++;
  const [id] = library.works.ingest([input({ doi: other })]);
  await lookup(library, other);
  assert.equal(library.works.pdf(id)?.hash, hash(next));
  assert.equal(f.work().pdf, null);
  assert.ok(f.work().updatedAt > before.updatedAt);
  assert.throws(() => library.works.delete(before.id, papers, false, before.updatedAt), /changed in another window/);
});

test('R7 downloading the same version again leaves the revision untouched', async t => {
  const bytes = await pdf(), api = account(bytes), f = fixture(t, api.fetch);
  f.local(false);
  const library = f.open();
  await library.connectZotero('KEY');
  await library.idle();
  await f.sync([own]);
  await lookup(library, doi);
  const before = f.work();
  fs.rmSync(path.join(f.dir, 'files', hash(bytes) + '.pdf'));
  await lookup(library, doi);
  assert.equal(api.state.calls.filter(url => url.endsWith('/file')).length, 2);
  assert.equal(f.work().pdf?.hash, hash(bytes));
  assert.equal(f.work().updatedAt, before.updatedAt);
});

test('R5 a changed attachment with no notes blocks stale deletion and edits, a reread leaves the revision untouched', async t => {
  const f = fixture(t), library = f.open();
  f.db.exec('DELETE FROM itemAnnotations');
  fs.writeFileSync(f.file, await pdf());
  await f.sync([own]);
  const first = f.work(), next = await pdf('Replacement');
  fs.writeFileSync(f.file, next);
  assert.equal(f.work().pdf?.hash, hash(next));
  const revision = f.work().updatedAt;
  assert.ok(revision > first.updatedAt);
  assert.throws(() => library.works.edit(first.id, { title: 'Stale' }, first.updatedAt), /changed in another window/);
  assert.throws(() => library.works.delete(first.id, papers, false, first.updatedAt), /changed in another window/);
  f.open();
  await f.sync();
  assert.equal(f.work().updatedAt, revision);
  f.db.exec('INSERT INTO deletedItems VALUES(2)');
  await f.sync();
  assert.ok(f.work().updatedAt > revision);
});

test('R5 moving a PDF advances both works even without annotations', async t => {
  const f = fixture(t);
  f.open();
  f.db.exec("DELETE FROM itemAnnotations; INSERT INTO items VALUES(8,1,1,'OTHER'); INSERT INTO itemData VALUES(8,1,5)");
  fs.writeFileSync(f.file, await pdf());
  await f.sync([own]);
  const first = f.work(), other = f.work('OTHER');
  f.db.exec('UPDATE itemAttachments SET parentItemID=8');
  await f.sync();
  assert.ok(f.work().updatedAt > first.updatedAt);
  assert.ok(f.work('OTHER').updatedAt > other.updatedAt);
});

for (const reason of ['missing', 'changed', 'changed during adoption']) {
  test('R5 first sync defers a destructive adoption when a bibliography is ' + reason, async t => {
    const bytes = await pdf(), api = account(bytes), f = fixture(t, api.fetch), library = f.open(), local = 'local/LOCAL123';
    f.db.exec("DELETE FROM settings WHERE key='userID'; DELETE FROM itemData WHERE fieldID=2; DELETE FROM itemCreators; UPDATE libraries SET version=1");
    fs.writeFileSync(f.file, bytes);
    await f.sync([local]);
    const first = f.work('PAPER', local), [mark] = (await library.notes.list(first.id)).notes;
    api.state.items[0] = { key: 'PAPER', itemType: 'journalArticle', title: 'Sampling in practice', tags: [{ tag: 'Web' }] };
    await library.connectZotero('KEY');
    await library.idle();
    await f.sync([local, own]);
    const online = f.work();
    assert.notEqual(online.id, first.id);
    let checks = 0, verifications = 0;
    library.imports.current = async () => {
      checks++;
      return reason === 'missing' ? { ...papers, unavailable: [{ id: 'p', name: 'Paper' }] }
        : { ...papers, unchanged: () => reason === 'changed during adoption' && ++verifications === 1 };
    };
    f.db.exec("INSERT INTO settings VALUES('account','userID','7')");
    await f.sync();
    assert.equal(library.works.zoteroOwner(local, 'PAPER'), first.id);
    assert.deepEqual(f.work('PAPER', local), first);
    assert.deepEqual((await library.notes.list(first.id)).notes, [mark]);
    assert.deepEqual(f.work(), online);
    f.db.exec("UPDATE itemDataValues SET value='Local change' WHERE valueID=1");
    api.state.items[0].title = 'Online change';
    api.state.version++;
    library.syncZotero();
    await library.idle();
    await f.sync();
    assert.equal(f.work('PAPER', local).title, 'Local change');
    assert.equal(f.work().title, 'Online change');
    assert.equal(checks, 1);
    library.imports.current = async () => papers;
    f.db.exec('UPDATE libraries SET version=2');
    for (let i = 0; i < 10; i++) f.advance();
    await f.sync();
    assert.equal((await library.works.list({}, papers)).total, 1);
    assert.equal(f.work().id, online.id);
    assert.equal(f.work().title, 'Local change');
    assert.equal((await library.notes.list(online.id)).notes.length, 1);
  });
}

test('R5 an adoption without a collision needs no bibliography check', async t => {
  const f = fixture(t), library = f.open(), local = 'local/LOCAL123';
  f.db.exec("DELETE FROM settings WHERE key='userID'");
  await f.sync([local]);
  const { id } = f.work('PAPER', local);
  let checks = 0;
  library.imports.current = async () => { checks++; return papers; };
  f.db.exec("INSERT INTO settings VALUES('account','userID','7')");
  await f.sync();
  assert.equal(f.work().id, id);
  assert.equal(checks, 0);
});

test('changing the selected folder cannot give the account a head start', async t => {
  const api = account(await pdf()), f = fixture(t, api.fetch), library = f.open();
  api.state.version = 9;
  api.state.items = [];
  f.db.exec('UPDATE libraries SET version=2');
  await library.connectZotero('KEY');
  await library.idle();
  await f.sync([own]);
  const { id } = f.work();
  const backup = path.join(f.dir, 'backup');
  fs.mkdirSync(backup);
  fs.copyFileSync(f.database, path.join(backup, 'zotero.sqlite'));
  library.setZoteroDir(backup);
  await library.idle();
  await f.sync();
  f.open();
  await f.sync();
  assert.equal(f.work().id, id);
  fs.truncateSync(path.join(backup, 'zotero.sqlite'), 50);
  const failed = f.open();
  assert.equal((await failed.zoteroSettings()).import?.problem, 'unreadable');
  await failed.idle();
  assert.equal(f.work().id, id);
});

test('rejecting a PDF protects a title-only work through trash and rename', async t => {
  const f = fixture(t), library = f.open();
  fs.writeFileSync(f.file, await pdf());
  f.db.exec('DELETE FROM itemData WHERE fieldID=2');
  await f.sync([own]);
  const work = f.work();
  library.remove(input(work.fields));
  assert.equal(f.work().pdf, null);
  assert.equal(library.search.hasPdf(), false);
  assert.equal(library.search.list('p', papers).withPdf, 0);
  f.db.exec('INSERT INTO deletedItems VALUES(1)');
  await f.sync();
  assert.equal(library.works.get(work.id, papers).pdf, null);
  f.db.exec("DELETE FROM deletedItems WHERE itemID=1; UPDATE itemDataValues SET value='Renamed' WHERE valueID=1");
  f.open();
  await f.sync();
  assert.equal(f.work().id, work.id);
  assert.equal(f.work().pdf, null);
});

for (const local of [true, false]) {
  test('the chosen ' + (local ? 'local' : 'account') + ' reading supplies the PDF and annotation', async t => {
    const online = await pdf(), offline = await pdf('Local'), api = account(online), f = fixture(t, api.fetch);
    api.state.version = local ? 1 : 5;
    f.local(false);
    const library = f.open();
    await library.connectZotero('KEY');
    await library.idle();
    await f.sync([own]);
    if (local) await lookup(library, doi);
    f.db.prepare('UPDATE libraries SET version=?').run(local ? 1 : 4);
    fs.writeFileSync(f.file, offline);
    f.local(true);
    await f.sync();
    const reopened = f.open();
    await f.sync();
    await lookup(reopened, doi);
    assert.equal(f.work().pdf?.hash, hash(local ? offline : online));
    assert.equal((await reopened.notes.list(f.work().id)).notes[0].comment, local ? 'Read' : 'Online');
    assert.equal(api.state.calls.filter(url => url.endsWith('/file')).length, 1);
    if (local) {
      f.db.exec('INSERT INTO deletedItems VALUES(2)');
      await f.sync();
      await lookup(reopened, doi);
      assert.equal(f.work().pdf, null);
    }
  });
}

test('a detached account edit cannot occupy the ID needed by a returning annotation', async t => {
  const bytes = await pdf(), api = account(bytes), f = fixture(t, api.fetch);
  f.local(false);
  const library = f.open();
  await library.connectZotero('KEY');
  await library.idle();
  await f.sync([own]);
  await lookup(library, doi);
  const { id } = f.work(), [online] = (await library.notes.list(id)).notes;
  library.notes.change(id, online.id, String(online.updatedAt), 'edit', { comment: 'Mine' });
  f.local(true);
  fs.writeFileSync(f.file, bytes);
  f.db.exec("DELETE FROM settings WHERE key='userID'; UPDATE libraries SET version=1");
  await f.sync(['local/LOCAL123', own]);
  const local = (await library.notes.list(id)).notes.find(n => n.id !== online.id)!;
  const undo = library.notes.change(id, local.id, String(local.updatedAt), 'delete');
  f.db.exec("INSERT INTO settings VALUES('account','userID','7')");
  await f.sync();
  library.notes.change(id, local.id, String(undo.updatedAt), 'restore');
  f.db.exec('INSERT INTO deletedItems VALUES(3)');
  await f.sync();
  f.db.exec('DELETE FROM deletedItems WHERE itemID=3');
  const reopened = f.open();
  await f.sync();
  const { notes } = await reopened.notes.list(id);
  assert.equal(notes.find(n => n.id === online.id)?.comment, 'Mine');
  assert.equal(notes.find(n => n.id !== online.id)?.comment, 'Read');
});

for (const local of [true, false]) {
  test('an identical ' + (local ? 'trashed' : 'undownloaded') + ' supplement never annotates the main PDF', async t => {
    const bytes = await pdf(), api = account(bytes), f = fixture(t, api.fetch);
    f.local(local);
    const library = f.open();
    if (local) {
      fs.writeFileSync(f.file, bytes);
      supplement(f, bytes);
      f.db.exec('UPDATE itemAnnotations SET parentItemID=7');
    } else {
      api.state.items.push({ ...api.state.items[1], key: 'SUPP', filename: 'supp.pdf' });
      api.state.items[2].parentItem = 'SUPP';
      await library.connectZotero('KEY');
      await library.idle();
    }
    await f.sync([own]);
    const { id } = f.work();
    if (local) {
      const [note] = (await library.notes.list(id)).notes;
      library.notes.change(id, note.id, String(note.updatedAt), 'edit', { comment: 'Mine' });
      f.db.exec('INSERT INTO deletedItems VALUES(7)');
      await f.sync();
    } else await lookup(library, doi);
    const reopened = f.open();
    await f.sync();
    assert.equal(f.work().pdf?.hash, hash(bytes));
    if (local) assert.equal((await reopened.notes.list(id)).notes[0].placement, null);
    assert.equal((await extractPdfAnnotations(await reopened.notes.annotated(id, hash(bytes)))).length, 0);
  });
}

test('disconnect removes an imported download from all PDF counts even when the author keeps the bytes', async t => {
  const bytes = await pdf(), api = account(bytes), f = fixture(t, api.fetch);
  f.local(false);
  const library = f.open();
  fs.writeFileSync(f.file, bytes);
  const [other] = library.works.ingest([input({ doi: '10.1234/other' })]);
  library.attachWorkPdf(other, f.file, hash(bytes));
  await library.connectZotero('KEY');
  await library.idle();
  await f.sync([own]);
  await lookup(library, doi);
  assert.equal(f.work().pdf?.source, 'zotero');
  assert.equal(library.search.list('p', papers).withPdf, 2);
  await f.sync([]);
  const before = f.work(), author = library.works.get(other, papers);
  library.disconnectZotero();
  const disconnected = f.work();
  assert.equal(disconnected.pdf, null);
  assert.ok(disconnected.updatedAt > before.updatedAt);
  assert.equal(library.works.pdf(other)?.source, 'author');
  assert.equal(library.search.list('p', papers).withPdf, 1);
  assert.equal((await library.works.list({ hasPdf: true }, papers)).total, 1);
  await library.connectZotero('KEY');
  await library.idle();
  await lookup(library, doi);
  assert.equal(f.work().pdf?.hash, hash(bytes));
  assert.ok(f.work().updatedAt > disconnected.updatedAt);
  assert.equal(library.works.get(other, papers).updatedAt, author.updatedAt);
  assert.throws(() => library.works.delete(before.id, papers, false, disconnected.updatedAt), /changed in another window/);
});

test('a lookup sharing another upload stays automatic until an explicit upload to this work', async t => {
  const bytes = await pdf(), f = fixture(t), library = f.open();
  fs.writeFileSync(f.file, bytes);
  const [other, work] = library.works.ingest([input({ doi: '10.1234/other' }), input({ doi })]);
  library.attachWorkPdf(other, f.file, hash(bytes));
  await lookup(library, doi);
  assert.equal(library.works.pdf(work)?.source, 'zotero');
  await f.sync([own]);
  const db = new DatabaseSync(path.join(f.dir, 'library.sqlite'));
  try {
    assert.equal(db.prepare('SELECT 1 FROM links JOIN work_identities USING(identity) WHERE workId=?').get(work), undefined);
  } finally { db.close(); }
  library.setUseZotero(false);
  assert.equal(f.work().pdf, null);
  assert.equal(library.search.list('p', papers).withPdf, 1);
  library.attachWorkPdf(work, f.file, hash(bytes));
  library.setUseZotero(true);
  await f.sync();
  assert.equal(f.work().pdf?.source, 'author');
  assert.equal((await extractPdfAnnotations(await library.notes.annotated(work, hash(bytes)))).length, 1);
  f.db.exec('INSERT INTO deletedItems VALUES(1)');
  await f.sync();
  assert.equal(library.works.pdf(work)?.source, 'author');
});

test('an unavailable bibliography delays the entire removal until it can be checked', async t => {
  const f = fixture(t), library = f.open();
  fs.writeFileSync(f.file, await pdf());
  await f.sync([own]);
  const work = f.work(), notes = await library.notes.list(work.id);
  let checks = 0;
  library.imports.current = async () => { checks++; return { ...papers, unavailable: [{ id: 'p', name: 'Paper' }] }; };
  f.db.exec('INSERT INTO deletedItems VALUES(1)');
  await library.zoteroSettings();
  await library.idle();
  assert.deepEqual(f.work(), work);
  assert.deepEqual(await library.notes.list(work.id), notes);
  // An open page polls. A paper that stays away must not import in a loop.
  for (let i = 0; i < 3; i++) assert.equal((await f.sync()).running, null);
  assert.equal(checks, 1);
  library.imports.current = async () => papers;
  for (let i = 0; i < 10; i++) f.advance();
  await library.zoteroSettings();
  await library.idle();
  assert.equal((await library.works.list({}, papers)).total, 0);
  const reopened = f.open();
  await f.sync();
  assert.equal((await reopened.works.list({}, papers)).total, 0);
});

// The six tables and two-column link writes in 674fff15, before Works existed.
function released(f: ReturnType<typeof fixture>, bytes: Buffer, owner: 'zotero' | 'author', uploadB = false) {
  fs.writeFileSync(f.file, bytes);
  const db = new DatabaseSync(path.join(f.dir, 'library.sqlite'));
  db.exec(`CREATE TABLE pdfs(hash TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE links(identity TEXT PRIMARY KEY, hash TEXT NOT NULL);
    CREATE TABLE rejected(identity TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(identity, hash));
    CREATE TABLE misses(identity TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE files(path TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime REAL NOT NULL, hash TEXT NOT NULL);
    CREATE TABLE settings(name TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  const digest = hash(bytes);
  const link = db.prepare('INSERT INTO links(identity,hash) VALUES (?,?) ON CONFLICT(identity) DO UPDATE SET hash=excluded.hash');
  db.prepare('INSERT INTO pdfs VALUES (?,?)').run(digest, JSON.stringify({ source: owner, pages: 4, text: 'none',
    added: 123, file: owner === 'zotero' ? f.file : undefined, url: null }));
  db.prepare('INSERT INTO files VALUES (?,?,?,?)').run(f.file, bytes.length, fs.statSync(f.file).mtimeMs, digest);
  if (owner === 'author') {
    fs.mkdirSync(path.join(f.dir, 'files'));
    fs.writeFileSync(path.join(f.dir, 'files', digest + '.pdf'), bytes);
    link.run('doi:10.1234/other', digest);
  }
  for (const id of identify(input({ doi, title: 'Sampling in practice', year: '2020' })).ids) link.run(id, digest);
  if (uploadB) link.run('doi:' + doi, digest);
  db.close();
}

for (const ingest of [false, true]) {
  test('released Zotero link follows a moved attachment with bibliography ingestion ' + ingest, async t => {
    const f = fixture(t), bytes = await pdf();
    released(f, bytes, 'zotero');
    f.db.exec("INSERT INTO items VALUES(8,1,1,'OTHER'); INSERT INTO itemData VALUES(8,1,5); UPDATE itemAttachments SET parentItemID=8");
    const library = f.open();
    if (ingest) library.works.ingest([input({ doi })]);
    await f.sync([own]);
    assert.equal(f.work().pdf, null);
    assert.equal(f.work('OTHER').pdf?.hash, hash(bytes));
    f.db.exec('INSERT INTO deletedItems VALUES(2)');
    await f.sync();
    f.open();
    await f.sync();
    assert.equal(f.work().pdf, null);
    assert.equal(f.work('OTHER').pdf, null);
  });
}

for (const upload of [true, false]) {
  test('released shared upload survives import and can be rejected after ' + (upload ? 'a second upload' : 'lookup alone'), async t => {
    const f = fixture(t), bytes = await pdf();
    released(f, bytes, 'author', upload);
    const library = f.open();
    await f.sync([own]);
    f.db.exec('INSERT INTO deletedItems VALUES(2)');
    await f.sync();
    assert.equal(f.work().pdf?.hash, hash(bytes));
    library.remove(input({ doi }));
    f.db.exec('DELETE FROM deletedItems WHERE itemID=2');
    const reopened = f.open();
    await f.sync();
    assert.equal(f.work().pdf, null);
    const [other] = reopened.works.ingest([input({ doi: '10.1234/other' })]);
    assert.equal(reopened.works.pdf(other)?.source, 'author');
  });
}

for (const lookupFirst of [true, false]) {
  test('another work’s upload cannot own an imported PDF with prior lookup ' + lookupFirst, async t => {
    const f = fixture(t), bytes = await pdf(), library = f.open();
    fs.writeFileSync(f.file, bytes);
    const [other] = library.works.ingest([input({ doi: '10.1234/other' })]);
    library.attachWorkPdf(other, f.file, hash(bytes));
    if (lookupFirst) {
      await lookup(library, doi);
      assert.equal(library.pdfOf(input({ doi }))?.pdf.source, 'zotero');
    }
    await f.sync([own]);
    assert.equal(f.work().pdf?.source, 'zotero');
    const { id } = f.work();
    f.db.exec('INSERT INTO deletedItems VALUES(1)');
    await f.sync();
    const reopened = f.open();
    await f.sync();
    assert.equal(reopened.works.pdf(other)?.source, 'author');
    assert.equal(reopened.works.resolve(id), undefined);
    assert.equal((await reopened.works.list({}, papers)).total, 1);
  });
}

test('opt-in libraries, imported metadata, manual tags, nested collections, trash and later author choices', async t => {
  const f = fixture(t), library = f.open();
  const before = fs.readFileSync(f.database);
  const first = await f.sync();
  assert.deepEqual(first.libraries, [
    { id: own, name: null, items: 1, annotations: 1, on: false },
    { id: 'groups/9', name: 'Lab', items: 1, annotations: 0, on: false },
  ]);
  assert.equal(first.last, null);
  assert.equal((await library.works.list({}, papers)).total, 0);
  library.setUseZotero(false);
  const status = await f.sync([own, 'groups/9']);
  assert.equal(status.last?.waiting, 1);
  assert.equal(status.last?.works, 2);
  assert.deepEqual(fs.readFileSync(f.database), before);
  const paper = f.work(), group = f.work('PAPER', 'groups/9');
  assert.notEqual(group.id, paper.id);
  assert.equal(group.zotero![0].url, 'zotero://select/groups/9/items/PAPER');
  assert.equal(paper.zotero![0].url, 'zotero://select/library/items/PAPER');
  assert.deepEqual(paper.authors, ['Grace Hopper', 'Science and Art']);
  assert.equal(paper.type, 'inproceedings');
  assert.equal(paper.year, 2020);
  assert.equal(paper.venue, 'The proceedings');
  assert.equal(paper.doi, doi);
  assert.deepEqual(paper.tags, ['Manual']);
  const tree = library.works.collections.list().collections;
  const methods = tree.find(c => c.name === 'Methods')!, sampling = tree.find(c => c.name === 'Sampling')!;
  assert.equal(sampling.parentId, methods.id);
  assert.deepEqual(paper.collections, [sampling.id]);
  assert.deepEqual(group.collections, [tree.find(c => c.name === 'Lab')!.id]);
  assert.deepEqual((await f.sync([own])).last?.works, 1);
  assert.deepEqual(f.work(), paper);
  library.works.edit(paper.id, { title: 'My title', tags: ['Methods/Sampling', 'Mine'] });
  library.works.addTags({ workIds: [paper.id], tags: ['Methods/Sampling'] });
  f.db.exec("UPDATE itemDataValues SET value='New title' WHERE valueID=1; UPDATE itemDataValues SET value='New venue' WHERE valueID=4; UPDATE collections SET collectionName='New' WHERE collectionID=1");
  await f.sync();
  assert.equal(f.work().title, 'My title');
  assert.equal(f.work().venue, 'New venue');
  assert.deepEqual(f.work().tags, ['Methods/Sampling', 'Mine']);
  assert.equal(library.works.collections.list().collections.find(c => c.id === methods.id)?.name, 'New');
  f.db.exec('INSERT INTO deletedCollections VALUES(1); INSERT INTO deletedItems VALUES(6)');
  await f.sync();
  assert.deepEqual(f.work().tags, ['Methods/Sampling', 'Mine']);
  assert.ok(library.works.resolve(group.id));
  f.db.exec('INSERT INTO deletedItems VALUES(1)');
  await f.sync([own, 'groups/9']);
  assert.equal(library.works.resolve(group.id), undefined);
  assert.deepEqual(library.works.get(paper.id, papers).tags, ['Methods/Sampling', 'Mine']);
  assert.equal(library.works.get(paper.id, papers).zotero, undefined);
});

test('import follows moves and refiling until a local change, with group folders and durable deletions', async t => {
  const f = fixture(t), { works } = f.open(), folders = works.collections;
  f.db.exec(`INSERT INTO collections VALUES(3,1,'C',NULL,'Other'),(4,2,'A',NULL,'Methods');
    INSERT INTO collectionItems VALUES(4,6)`);
  await f.sync([own, 'groups/9']);
  const tree = () => folders.list().collections;
  const root = tree().find(c => c.name === 'Methods' && !c.parentId)!;
  const child = tree().find(c => c.parentId === root.id)!;
  const other = tree().find(c => c.name === 'Other')!;
  const group = tree().find(c => c.name === 'Lab')!;
  const sameName = tree().find(c => c.parentId === group.id)!;
  assert.equal(sameName.name, root.name);
  assert.deepEqual(f.work('PAPER', 'groups/9').collections, [sameName.id]);
  assert.deepEqual(f.work().collections, [child.id]);
  f.db.exec('UPDATE collections SET parentCollectionID=3 WHERE collectionID=2; UPDATE collectionItems SET collectionID=1 WHERE itemID=1');
  await f.sync();
  assert.equal(tree().find(c => c.id === child.id)?.parentId, other.id);
  assert.deepEqual(f.work().collections, [root.id]);
  folders.edit(child.id, { name: 'Local', parentId: null });
  folders.file({ workIds: [f.work().id], remove: [root.id], add: [child.id] });
  folders.remove(sameName.id);
  f.db.exec(`UPDATE collections SET collectionName='Remote',parentCollectionID=1 WHERE collectionID=2;
    DELETE FROM collections WHERE collectionID=3; UPDATE collectionItems SET collectionID=2 WHERE itemID=1`);
  await f.sync();
  assert.deepEqual(tree().find(c => c.id === child.id), { name: 'Local', id: child.id, parentId: null });
  assert.ok(!tree().some(c => c.id === other.id || c.parentId === group.id));
  f.db.exec('DELETE FROM collectionItems WHERE itemID=1');
  await f.sync();
  assert.deepEqual(f.work().collections, [child.id]);
  const reopened = f.open();
  await f.sync();
  assert.deepEqual(reopened.works.collections.list().collections.map(c => c.name), ['Lab', 'Local', 'Methods']);
  assert.deepEqual(f.work().collections, [child.id]);
});

test('a tag rename and deletion survive import and a trashed import keeps its notes, metadata, PDF and filing', async t => {
  const f = fixture(t), library = f.open(), { works } = library;
  fs.writeFileSync(f.file, await pdf());
  await f.sync([own]);
  const { id } = f.work();
  works.changeTag({ name: 'Manual', rename: 'Renamed' });
  f.db.exec("INSERT INTO tags VALUES(3,'New'); INSERT INTO itemTags VALUES(1,3,0)");
  await f.sync();
  assert.deepEqual(f.work().tags, ['Renamed', 'New']);
  works.changeTag({ name: 'New' }, true);
  f.db.exec("UPDATE itemDataValues SET value='Updated' WHERE valueID=1");
  await f.sync();
  assert.deepEqual(f.work().tags, ['Renamed']);
  works.trash({ workIds: [id] }, papers);
  const before = works.get(id, papers);
  assert.equal(before.notes, 1);
  f.db.exec(`UPDATE itemDataValues SET value='Remote edit' WHERE valueID=1;
    DELETE FROM collectionItems; DELETE FROM itemTags; INSERT INTO deletedItems VALUES(3)`);
  await f.sync();
  assert.deepEqual(works.get(id, papers), before);
  assert.equal((await works.list({}, papers)).total, 0);
  f.db.exec('INSERT INTO deletedItems VALUES(1)');
  await f.sync();
  assert.deepEqual(works.get(id, papers), before);
  works.trash({ workIds: [id], restore: true }, papers);
  assert.equal(f.work().pdf?.hash, before.pdf?.hash);
  assert.equal(f.work().notes, 1);
  works.trash({ workIds: [id] }, papers);
  works.emptyTrash({}, papers, false);
  f.db.exec('DELETE FROM deletedItems WHERE itemID IN (1,3)');
  await f.sync();
  assert.equal((await works.list({}, papers)).total, 0);
});

test('an incomplete collection read cannot unfile a protected Zotero item', async t => {
  const f = fixture(t), { works } = f.open();
  await f.sync([own]);
  const before = f.work(), folders = works.collections.list();
  // The membership still exists, but its collection row is unreadable.
  f.db.exec('DELETE FROM collections WHERE collectionID=2');
  await f.sync();
  assert.deepEqual(f.work(), before);
  assert.deepEqual(works.collections.list(), folders);
  f.db.exec("INSERT INTO collections VALUES(2,1,'B',1,'Renamed')");
  await f.sync();
  assert.deepEqual(f.work().collections, before.collections);
  assert.equal(works.collections.list().collections.find(c => c.id === before.collections[0])?.name, 'Renamed');
  f.db.exec('DELETE FROM collectionItems; DELETE FROM collections WHERE collectionID=2');
  await f.sync();
  assert.deepEqual(f.work().collections, []);
  assert.equal(works.collections.list().collections.length, 1);
});

test('a phase 2 library reindexes edited fields and drops only imported path tags on refresh', async t => {
  const f = fixture(t), { works } = f.open();
  await f.sync([own]);
  const { id } = f.work();
  const [other] = works.ingest([input({ title: 'Another work' })]);
  works.edit(other, { tags: ['Methods/Sampling'], fields: { abstract: 'searchable' } });
  const db = new DatabaseSync(path.join(f.dir, 'library.sqlite'));
  db.prepare("UPDATE works SET data=json_insert(data,'$.tags[#]','Methods/Sampling') WHERE id=?").run(id);
  db.exec(`UPDATE zotero_items SET tags='["Manual","Methods/Sampling"]';
    DROP TABLE work_collections; DROP TABLE collections; DROP TABLE ignored_collections; DROP TABLE tag_colors; DROP INDEX works_by_title;
    ALTER TABLE zotero_items DROP COLUMN filing;`);
  for (const column of ['trashedAt', 'lastRead', 'preferredPdf', 'filed', 'byline', 'creator', 'venue', 'kind', 'compactTitle']) {
    db.exec('ALTER TABLE works DROP COLUMN ' + column);
  }
  db.close();
  const reopened = f.open();
  await f.sync();
  assert.deepEqual(f.work().tags, ['Manual']);
  assert.equal(f.work().collections.length, 1);
  const page = await reopened.works.list({ q: 'searchable' }, papers);
  assert.deepEqual(page.works.map(w => [w.id, w.tags, w.lastRead, w.trashedAt]), [[other, ['Methods/Sampling'], null, null]]);
});

test('PDF arrival places all mark types on rotated crops, skips external marks and preserves annotations through replacement', async t => {
  const f = fixture(t), library = f.open();
  const add = (id: number, type: number, color: string, pos: object, external = 0) => {
    f.db.prepare('INSERT INTO items VALUES(?,3,1,?)').run(id, 'A' + id);
    f.db.prepare("INSERT INTO itemAnnotations VALUES(?,2,?,'Sample',?,?,'Author',?,?)").run(id, type, 'Note ' + id, color, JSON.stringify(pos), external);
  };
  const base = JSON.parse(position);
  add(10, 5, '#ff6666', { ...base, pageIndex: 1, nextPageRects: base.rects });
  add(11, 2, '#2ea8e5', base);
  add(12, 3, '#5fb236', { ...base, pageIndex: 3 });
  add(13, 4, '#a28ae5', { pageIndex: 2, paths: [[101, 201, 219, 259]], width: 2 });
  add(14, 6, '#f19837', { ...base, rotation: 90 });
  add(15, 1, '#000000', base, 1);
  add(16, 9, '#000000', base);
  assert.equal((await f.sync([own])).last?.waiting, 7);
  const bytes = await pdf();
  fs.writeFileSync(f.file, bytes);
  assert.deepEqual((await f.sync()).last, { at: 123456, works: 1, notes: 7, waiting: 0, unsupported: 1 });
  const work = f.work();
  assert.equal(work.pdf?.hash, hash(bytes));
  const { notes } = await library.notes.list(work.id);
  assert.equal(notes.length, 7);
  const mark = (type: string, page: number) => notes.find(n => n.zotero?.type === type && n.page === page)!;
  assert.deepEqual(mark('highlight', 0).rect, [.15, .7, .45, .8]);
  assert.deepEqual(mark('underline', 1).rects, [[.2, .15, .3, .45]]);
  assert.deepEqual(mark('underline', 2).rect, [.55, .2, .85, .3]);
  assert.equal(mark('underline', 2).group, 'red');
  assert.equal(mark('underline', 2).zotero?.author, 'Author');
  assert.deepEqual(mark('image', 3).rect, [.7, .55, .8, .85]);
  assert.equal(mark('image', 3).group, 'green');
  assert.deepEqual(mark('ink', 2).rect, [.55, .2, .85, .3]);
  assert.equal(mark('ink', 2).group, 'purple');
  assert.equal(mark('text', 0).group, 'orange');
  assert.deepEqual(mark('text', 0).rect, [.225, .65, .375, .85]);
  assert.equal(mark('note', 0).kind, 'sticky');
  assert.equal(mark('note', 0).group, undefined);
  assert.equal(mark('highlight', 0).quote, 'Test quote');
  assert.equal(mark('highlight', 0).group, 'yellow');
  const replacement = await pdf('Other text');
  fs.writeFileSync(f.file, replacement);
  // Remove the deliberately unknown annotation before testing replacement
  // on a fully interpretable database.
  f.db.exec("INSERT INTO deletedItems VALUES(16); UPDATE itemAnnotations SET comment='Revised' WHERE itemID=3");
  await f.sync();
  assert.equal(f.work().pdf?.hash, hash(replacement));
  const highlight = (await library.notes.list(work.id)).notes.find(n => n.zotero?.type === 'highlight')!;
  assert.equal(highlight.pdfHash, hash(bytes));
  assert.equal(highlight.placement, null);
  assert.equal(highlight.comment, 'Revised');
});

test('edits, deletion and undo are durable independently of synced and identical manual notes', async t => {
  const f = fixture(t);
  fs.writeFileSync(f.file, await pdf());
  f.db.exec(`INSERT INTO items VALUES(7,3,1,'OTHER'),(8,3,1,'THIRD');
    INSERT INTO itemAnnotations SELECT 7,parentItemID,type,text,comment,color,authorName,position,0 FROM itemAnnotations WHERE itemID=3;
    INSERT INTO itemAnnotations SELECT 8,parentItemID,type,text,comment,color,authorName,position,0 FROM itemAnnotations WHERE itemID=3;`);
  let library = f.open();
  await f.sync([own]);
  const { id } = f.work();
  const list = async () => (await library.notes.list(id)).notes;
  const [first, second, third] = await list();
  const { pdfHash, kind, quote, comment, group, rect, rects, page } = first;
  const manual = await library.notes.add(id, randomUUID(), { pdfHash, kind, quote, comment, group, rect, rects, page });
  const change = (n: Pick<LibraryNote, 'id' | 'updatedAt'>, action: 'edit' | 'delete' | 'restore') =>
    library.notes.change(id, n.id, String(n.updatedAt), action, { group: 'purple', comment: 'Mine' });
  const edited = change(first, 'edit') as LibraryNote;
  assert.equal(edited.zotero?.state, 'edited');
  const restored = change(change(second, 'delete'), 'restore') as LibraryNote;
  assert.equal(restored.zotero?.state, 'synced');
  change(restored, 'delete');
  f.advance();
  assert.equal((await list()).length, 3);
  f.db.exec("UPDATE itemAnnotations SET comment='Updated'");
  library = f.open();
  await f.sync();
  assert.deepEqual((await list()).map(n => n.id).sort(), [manual.id, first.id, third.id].sort());
  assert.equal((await list()).find(n => n.id === third.id)?.comment, 'Updated');
  f.db.exec('INSERT INTO deletedItems VALUES(3),(7),(8),(1)');
  await f.sync();
  assert.deepEqual((await list()).map(n => n.comment).sort(), ['Mine', 'Read']);
  assert.equal(library.works.get(id, papers).zotero, undefined);
});

test('matching never joins works or imports identifiers, even through URLs and after a correction', async t => {
  const f = fixture(t), library = f.open();
  const [exact, arxiv] = library.works.ingest([input({ doi, title: 'Existing' }), input({ eprint: '2203.01835', title: 'Another work' })]);
  f.db.exec(`INSERT INTO itemDataValues VALUES(6,'arXiv:2203.01835'),(7,'https://arxiv.org/abs/2203.01835');
    INSERT INTO itemData VALUES(1,6,6),(1,7,7);
    INSERT INTO items VALUES(7,1,1,'ALSO'); INSERT INTO itemData VALUES(7,2,2);`);
  await f.sync([own]);
  assert.equal(f.work().id, exact);
  assert.equal(f.work().title, 'Existing');
  assert.equal(f.work().arxiv, null);
  assert.equal(f.work().url, null);
  assert.equal(f.work().zotero!.length, 2);
  assert.equal(library.works.resolve(arxiv), arxiv);
  library.works.edit(exact, { doi: '10.1234/corrected' });
  const [owner] = library.works.ingest([input({ doi, title: 'Another owner' })]);
  f.db.exec("UPDATE itemDataValues SET value='Changed' WHERE valueID=1");
  await f.sync();
  assert.equal(f.work().id, exact);
  assert.equal(f.work().doi, '10.1234/corrected');
  assert.equal(library.works.get(owner, papers).zotero, undefined);
  assert.equal((await library.works.list({}, papers)).total, 3);
});

test('one compatible title and byline fills gaps, conflicting or ambiguous title matches remain separate', async t => {
  const f = fixture(t), library = f.open();
  const fields = { title: 'Sampling in practice', author: 'Grace Hopper and {Science and Art}' };
  const [id] = library.works.ingest([input(fields)]);
  await f.sync([own]);
  assert.equal(f.work().id, id);
  assert.equal(f.work().doi, null);
  assert.equal(f.work().venue, 'The proceedings');
  library.works.edit(id, { doi: '10.1234/conflict' });
  f.db.exec(`INSERT INTO items VALUES(7,1,1,'NEW'),(8,1,1,'UNCLEAR');
    INSERT INTO itemData VALUES(7,1,1),(7,2,2),(8,1,1);
    INSERT INTO itemCreators SELECT 7,creatorID,creatorTypeID,orderIndex FROM itemCreators WHERE itemID=1;
    INSERT INTO itemCreators SELECT 8,creatorID,creatorTypeID,orderIndex FROM itemCreators WHERE itemID=1;`);
  await f.sync();
  assert.notEqual(f.work('NEW').id, id);
  assert.equal((await library.works.list({}, papers)).total, 3);
  library.works.delete(f.work('NEW').id, papers);
  f.db.exec("UPDATE itemDataValues SET value='Later title' WHERE valueID=1");
  const reopened = f.open();
  await f.sync();
  assert.equal(reopened.works.zoteroOwner(own, 'NEW'), undefined);
});

test('a bibliography merge moves item links, PDF and notes, and a later trash only unlinks the work', async t => {
  const f = fixture(t), library = f.open();
  const [older] = library.works.ingest([input({ eprint: '2203.01835', title: 'Preprint' })]);
  f.advance();
  fs.writeFileSync(f.file, await pdf());
  await f.sync([own]);
  const original = f.work();
  const [note] = (await library.notes.list(original.id)).notes;
  const [merged] = library.works.ingest([input({ doi, eprint: '2203.01835', title: 'Published' })]);
  assert.equal(merged, older);
  assert.equal(f.work().id, older);
  assert.equal(f.work().pdf?.hash, original.pdf?.hash);
  f.db.exec("UPDATE itemAnnotations SET comment='After merger'");
  await f.sync();
  const [changed] = (await library.notes.list(merged)).notes;
  assert.equal(changed.id, note.id);
  assert.equal(changed.comment, 'After merger');
  f.db.exec('INSERT INTO deletedItems VALUES(1)');
  await f.sync();
  assert.ok(library.works.resolve(merged));
  assert.equal((await library.notes.list(merged)).notes.length, 0);
});

test('a busy, truncated or unknown database and a missing or disabled source never retract good data', async t => {
  const f = fixture(t), library = f.open();
  await f.sync([own]);
  const { id } = f.work();
  f.db.exec('PRAGMA cache_size=2; BEGIN EXCLUSIVE; INSERT INTO deletedItems VALUES(1); CREATE TABLE spill(x); INSERT INTO spill VALUES(zeroblob(500000))');
  assert.equal((await library.zoteroSettings()).import?.problem, 'busy');
  assert.equal(f.work().id, id);
  f.db.exec("ROLLBACK; UPDATE version SET version=119; INSERT INTO deletedItems VALUES(1)");
  assert.equal((await library.zoteroSettings()).import?.problem, 'unreadable');
  assert.equal(f.work().id, id);
  f.db.close();
  const bytes = fs.readFileSync(f.database);
  fs.truncateSync(f.database, 150);
  assert.equal((await library.zoteroSettings()).import?.problem, 'unreadable');
  assert.equal(f.work().id, id);
  fs.writeFileSync(f.database, bytes);
  f.local(false);
  await f.sync([]);
  assert.equal(f.work().id, id);
});

test('a first reading of a newer Zotero schema still adds works', async t => {
  const f = fixture(t);
  f.db.exec('UPDATE version SET version=134');
  f.open();
  await f.sync([own]);
  assert.equal(f.work().title, 'Sampling in practice');
});

test('a Zotero newer than Papilot knows still brings in works, and retracts none until Papilot knows it', async t => {
  const f = fixture(t), library = f.open();
  fs.writeFileSync(f.file, await pdf());
  await f.sync([own]);
  const { id } = f.work();
  f.db.exec(`UPDATE version SET version=999; INSERT INTO deletedItems VALUES(1),(3);
    INSERT INTO items VALUES(10,1,1,'NEW'); INSERT INTO itemDataValues VALUES(10,'A later paper'); INSERT INTO itemData VALUES(10,1,10)`);
  await f.sync();
  assert.equal(f.work('NEW').title, 'A later paper');
  assert.equal(f.work().id, id);
  assert.equal((await library.notes.list(id)).notes.length, 1);
  f.db.exec('UPDATE version SET version=133');
  await f.sync();
  assert.equal(library.works.zoteroOwner(own, 'PAPER'), undefined);
  f.db.exec('UPDATE version SET version=999; DROP TABLE itemAnnotations');
  assert.equal((await library.zoteroSettings()).import?.problem, 'unreadable');
  assert.equal(f.work('NEW').title, 'A later paper');
});

test('attachment identity survives shared bytes, a supplement and an independent replacement', async t => {
  const f = fixture(t), library = f.open();
  const other = path.join(path.dirname(f.file), 'twin.pdf'), supplement = path.join(path.dirname(f.file), 'supp.pdf');
  const bytes = await pdf(), changed = await pdf('Revised'), extra = await pdf('Supplement');
  fs.writeFileSync(f.file, bytes);
  fs.writeFileSync(other, bytes);
  fs.writeFileSync(supplement, extra);
  f.db.exec("INSERT INTO items VALUES(7,2,2,'TWIN'),(8,2,1,'SUPP'),(9,3,1,'OTHER')");
  f.db.prepare("INSERT INTO itemAttachments VALUES(7,6,2,'application/pdf',?),(8,1,2,'application/pdf',?)").run(other, supplement);
  f.db.exec(`INSERT INTO itemAnnotations VALUES(9,8,1,'Supplement','Extra','#e56eee',NULL,'${position}',0)`);
  await f.sync([own, 'groups/9']);
  const paper = f.work();
  assert.equal(paper.pdf?.hash, hash(bytes));
  const notes = (await library.notes.list(paper.id)).notes;
  assert.equal(notes.find(n => n.comment === 'Extra')?.pdfHash, hash(extra));
  assert.equal(notes.find(n => n.comment === 'Extra')?.group, 'purple');
  fs.writeFileSync(other, changed);
  assert.equal(f.work('PAPER', 'groups/9').pdf?.hash, hash(changed));
  assert.equal(f.work().pdf?.hash, hash(bytes));
  assert.equal(library.file(hash(bytes)), f.file);
});

test('a phase 1 library migrates in place with its authors, work edits, collections and reading notes intact', async t => {
  const f = fixture(t), original = f.open(), [work] = original.works.ingest([input({ doi, title: 'Saved' })]);
  original.works.edit(work, { tags: ['Own'], title: 'Mine' });
  original.works.collect(work, 'p', true, papers);
  const bytes = await pdf();
  fs.writeFileSync(f.file, bytes);
  original.attachWorkPdf(work, f.file, hash(bytes));
  await original.idle();
  const note = await original.notes.add(work, randomUUID(), { pdfHash: hash(bytes), kind: 'region', page: 0, rect: [.1, .2, .3, .4], quote: '', comment: 'Existing' });
  const db = new DatabaseSync(path.join(f.dir, 'library.sqlite'));
  db.exec('DROP TABLE zotero_items; DROP TABLE zotero_ignored; DROP TABLE zotero_notes; DROP TABLE zotero_downloads');
  db.close();
  const reopened = f.open();
  await f.sync([own]);
  assert.equal(f.work().id, work);
  assert.equal(f.work().title, 'Mine');
  assert.deepEqual(f.work().collectedFor, [{ id: 'p', name: 'Paper' }]);
  assert.ok(f.work().tags.includes('Own'));
  assert.deepEqual((await reopened.notes.list(work)).notes.find(n => n.id === note.id), note);
});


function populate(f: ReturnType<typeof fixture>, size: number, bytes: Buffer) {
  const db = f.db;
  db.exec('BEGIN; DELETE FROM items; DELETE FROM itemAttachments; DELETE FROM itemAnnotations; DELETE FROM itemData');
  const item = db.prepare('INSERT INTO items VALUES(?,?,1,?)');
  const attachment = db.prepare("INSERT INTO itemAttachments VALUES(?,?,2,'application/pdf',?)");
  const mark = db.prepare("INSERT INTO itemAnnotations VALUES(?,?,1,'Test quote','Read','#ffd400',NULL,?,0)");
  const field = db.prepare('INSERT INTO itemData VALUES(?,?,?)'), value = db.prepare('INSERT INTO itemDataValues VALUES(?,?)');
  for (let i = 0; i < size; i++) {
    const id = i * 4 + 100;
    item.run(id, 1, 'W' + i);
    item.run(id + 1, 2, 'F' + i);
    value.run(id, 'Title of work ' + i);
    value.run(id + 1, '10.1234/work' + i);
    field.run(id, 1, id);
    field.run(id, 2, id + 1);
    const file = path.join(path.dirname(f.file), i + '.pdf');
    fs.writeFileSync(file, Buffer.concat([bytes, Buffer.from('\n% ' + i)]));
    attachment.run(id + 1, id, file);
    for (let j = 2; j <= 3; j++) {
      item.run(id + j, 3, 'N' + (id + j));
      mark.run(id + j, id + 1, position);
    }
  }
  db.exec('COMMIT');
}

test('batched import places two annotations per PDF and unchanged second pass is a no-op', { timeout: 180000 }, async t => {
  const f = fixture(t), library = f.open();
  const n = process.env.PAPILOT_IMPORT_BENCHMARK ? 5000 : 50;
  populate(f, n, await pdf());
  let longest = 0, last = performance.now(), peak = process.memoryUsage.rss();
  const start = last;
  const interval = setInterval(() => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    peak = Math.max(peak, process.memoryUsage.rss());
    last = now;
  }, 1);
  t.after(() => clearInterval(interval));
  const initial = await library.zoteroSettings(false, { libraries: [own] });
  assert.equal(initial.import!.running!.total, n);
  await library.idle();
  const end = performance.now();
  const status = await library.zoteroSettings();
  await library.idle();
  const elapsed = performance.now() - end;
  clearInterval(interval);
  t.diagnostic(`${n} works, ${n * 2} notes: ${(end - start).toFixed(1)} ms, longest timer gap ${longest.toFixed(1)} ms, unchanged ${elapsed.toFixed(1)} ms, peak RSS ${(peak / 1024 ** 2).toFixed(1)} MiB`);
  assert.equal(status.import!.last!.notes, n * 2);
  assert.equal(status.import!.last!.works, n);
  assert.equal(status.import!.running, null);
  assert.equal((await library.works.list({}, papers)).total, n);
  f.db.exec("UPDATE itemDataValues SET value='A revised title' WHERE valueID=100");
  const changed = await measure(() => f.sync());
  t.diagnostic(`One changed item in ${n} works: ${changed}`);
  assert.equal(f.work('W0').title, 'A revised title');
  assert.equal((await library.notes.list(f.work('W1').id)).notes.length, 2);
  const list = await measure(async () => {
    const page = await library.works.list({ limit: n, hasPdf: true }, papers);
    assert.equal(page.works.length, n);
    assert.ok(page.works.every(w => w.pdf?.source === 'zotero'));
  });
  const report = await measure(async () => {
    assert.equal(library.search.list('p', papers).withPdf, n);
    assert.ok(library.search.hasPdf());
  });
  t.diagnostic(`List ${n} with PDF filter: ${list}. First CLI page and count: ${report}`);
  // Supply deterministic extracted lines. Measure indexing separately from
  // searching the completed index, without running a PDF extractor.
  for (let i = 0; i < n; i++) {
    const digest = hash(fs.readFileSync(path.join(path.dirname(f.file), i + '.pdf')));
    fs.writeFileSync(path.join(f.dir, 'text', digest + '.json'), JSON.stringify({ key: digest,
      lines: [{ id: 'p1-l1', text: 'Study specimen' + i, page: 0, rect: [.1, .1, .5, .3] }] }));
  }
  try {
    const index = await measure(async () => {
      while ((await library.search.find({ q: '' }, papers)).indexing) await delay(20);
    });
    const find = await measure(async () => {
      const page = await library.search.find({ q: 'specimen' + (n - 1) }, papers);
      assert.equal(page.matches[0]?.workId, f.work('W' + (n - 1)).id);
    });
    t.diagnostic(`Index ${n}: ${index}. Search: ${find}`);
  } finally { await library.search.stop(); }
});

test('between batches an edit, deletion, tag, upload, correction, PDF removal, citation and restart win', async t => {
  const f = fixture(t), library = f.open();
  const bytes = await pdf();
  populate(f, 72, bytes);
  const upload = await pdf('Uploaded');
  fs.writeFileSync(f.file, upload);
  await library.zoteroSettings(false, { libraries: [own] });
  while (!library.works.zoteroOwner(own, 'W0')) await setImmediate();
  const byKey = (i: number) => f.work('W' + i);
  assert.equal(library.works.zoteroOwner(own, 'W71'), undefined);
  library.works.edit(byKey(1).id, { title: 'Mine' });
  library.works.delete(byKey(2).id, papers);
  library.works.addTags({ workIds: [byKey(3).id], tags: ['Saved'] });
  library.attachWorkPdf(byKey(4).id, f.file, hash(upload));
  library.works.edit(byKey(5).id, { doi: '10.1234/new' });
  const [cited] = library.works.ingest([input({ title: 'As cited', doi: '10.1234/work6' })]);
  assert.equal(cited, byKey(6).id);
  while (!byKey(0).pdf) await setImmediate();
  library.remove(input({ doi: '10.1234/work0' }));
  assert.equal(byKey(0).pdf, null);
  await library.text(hash(upload));
  const reopened = f.open();
  reopened.followZotero();
  await reopened.idle();
  assert.equal((await reopened.works.list({}, papers)).total, 71);
  assert.equal(byKey(0).pdf, null);
  assert.equal(byKey(1).title, 'Mine');
  assert.equal(reopened.works.zoteroOwner(own, 'W2'), undefined);
  assert.deepEqual(byKey(3).tags, ['Saved']);
  assert.equal(byKey(4).pdf?.hash, hash(upload));
  assert.equal(byKey(5).doi, '10.1234/new');
  assert.equal(byKey(5).pdf, null);
  assert.equal(byKey(6).title, 'As cited');
  assert.equal((await reopened.notes.list(byKey(71).id)).notes.length, 2);
});


function account(bytes: Buffer) {
  const state = { bytes, version: 1, broken: '', denied: false, backoff: false, drift: false, deleted: [] as string[], calls: [] as string[],
    items: [
      { key: 'PAPER', itemType: 'journalArticle', title: 'Online title', DOI: doi, date: '2022', publicationTitle: 'Journal',
        creators: [{ creatorType: 'author', name: 'Online Institute' }], tags: [{ tag: 'Manual' }, { tag: 'Automatic', type: 1 }], collections: ['B'] },
      { key: 'PDF1', itemType: 'attachment', parentItem: 'PAPER', contentType: 'application/pdf', filename: 'paper.pdf', linkMode: 'imported_file', md5: md5(bytes) },
      { key: 'MARK', itemType: 'annotation', parentItem: 'PDF1', annotationType: 'highlight', annotationColor: '#ff6666',
        annotationText: 'Test quote', annotationComment: 'Online', annotationPosition: position },
      { key: 'NOTE', itemType: 'note', parentItem: 'PAPER', note: 'Not imported' },
    ] as Record<string, unknown>[] };
  const fetch: Fetch = async url => {
    state.calls.push(url);
    const { pathname, searchParams } = new URL(url);
    if (pathname === '/keys/current') return Response.json({ userID: 7, username: 'User',
      access: { user: { library: true, notes: false }, groups: { all: { library: !state.denied } } } },
    { headers: state.backoff ? { 'retry-after': '5' } : {} });
    const headers = { 'last-modified-version': String(state.version) };
    if (pathname === '/users/7/groups') return Response.json([{ id: 9, data: { name: 'Lab' } }], { headers: { 'total-results': '1' } });
    if (pathname === '/users/7/items/PDF1/file') return new Response(new Uint8Array(state.bytes));
    if (pathname.endsWith('/deleted')) return Response.json({ items: state.deleted }, { headers });
    if (pathname === state.broken) return new Response(null, { status: 503 });
    if (pathname.endsWith('/collections') && state.drift) headers['last-modified-version'] = String(state.version + 1);
    const since = Number(searchParams.get('since'));
    const data = since >= state.version || pathname.startsWith('/groups/') ? [] : pathname.endsWith('/collections')
      ? [{ key: 'A', name: 'Methods' }, { key: 'B', name: 'Online', parentCollection: 'A' }] : state.items;
    return Response.json(data.map(item => ({ data: item })), { headers: { ...headers, 'total-results': String(data.length) } });
  };
  return { fetch, state };
}

test('account import picks up empty nested collections even when no work is filed in Zotero', async t => {
  const api = account(await pdf()), f = fixture(t, api.fetch);
  f.local(false);
  api.state.items[0].collections = [];
  const library = f.open();
  await library.connectZotero('KEY');
  await library.idle();
  await f.sync([own]);
  const folders = library.works.collections.list().collections;
  assert.deepEqual(folders.map(c => c.name), ['Methods', 'Online']);
  assert.equal(folders[1].parentId, folders[0].id);
  assert.deepEqual(f.work().collections, []);
  // A phase 2 cache could already have the current item version without
  // ever having requested the collection tree.
  const store = new AccountStore(f.dir), cache = store.cache()!;
  const old = cache.libraries.find(l => l.prefix === own)!;
  old.collections = {};
  delete old.collectionsRead;
  store.saveCache(cache);
  const reopened = f.open();
  await f.sync();
  reopened.syncZotero();
  await reopened.idle();
  assert.deepEqual(Object.keys(store.cache()!.libraries.find(l => l.prefix === own)!.collections).sort(), ['A', 'B']);
  assert.deepEqual(reopened.works.collections.list().collections.map(c => c.name), ['Methods', 'Online']);
});

test('account backfills old caches once, imports annotations on demand, follows incremental updates and retains data through failures', async t => {
  const bytes = await pdf(), api = account(bytes), { state } = api;
  const f = fixture(t, api.fetch);
  f.local(false);
  const store = new AccountStore(f.dir);
  store.save({ userID: 7, key: 'TEST', username: 'User', savedAt: 1 });
  fs.writeFileSync(path.join(f.dir, 'zotero-account-items.json'), JSON.stringify({ userID: 7, synced: 12,
    libraries: [{ name: null, prefix: own, items: {}, files: {}, version: 1 }] }));
  const library = f.open();
  await library.zoteroSettings();
  await library.idle();
  assert.ok(state.calls.some(url => url.includes('users/7/items?since=0')));
  const initial = await f.sync([own]);
  assert.equal(initial.last?.waiting, 1);
  assert.equal(initial.hiddenGroups, undefined);
  const paper = f.work();
  assert.deepEqual(paper.tags, ['Manual']);
  assert.deepEqual(paper.collections, [library.works.collections.list().collections.find(c => c.name === 'Online')!.id]);
  assert.equal(paper.venue, 'Journal');
  assert.deepEqual(paper.authors, ['Online Institute']);
  assert.equal(paper.pdf, null);
  assert.ok(!state.calls.some(url => url.endsWith('/file')));
  const ref = input({ doi });
  library.syncZotero();
  library.status([ref], { online: false, zotero: true, start: true });
  await library.idle();
  assert.equal(state.calls.filter(url => url.endsWith('/file')).length, 1);
  assert.ok(state.calls.some(url => url.includes('users/7/items?since=1')));
  assert.equal(f.work().pdf?.hash, hash(bytes));
  const note = (await library.notes.list(paper.id)).notes[0];
  assert.equal(note.comment, 'Online');
  assert.equal(library.zoteroStatus().import?.last?.waiting, 0);
  state.items[2].annotationComment = 'Later';
  state.version++;
  library.syncZotero();
  await library.idle();
  assert.equal((await library.notes.list(paper.id)).notes[0].comment, 'Later');
  state.version++;
  state.deleted = ['MARK'];
  state.drift = true;
  library.syncZotero();
  await library.idle();
  assert.equal(library.zoteroStatus().import?.problem, 'unreachable');
  assert.equal((await library.notes.list(paper.id)).notes.length, 1);
  state.drift = false;
  state.broken = '/users/7/items';
  library.syncZotero();
  await library.idle();
  assert.equal(library.zoteroStatus().import?.problem, 'unreachable');
  assert.equal((await library.notes.list(paper.id)).notes.length, 1);
  state.broken = '';
  state.backoff = true;
  const before = state.calls.length;
  library.syncZotero();
  await library.idle();
  assert.equal(state.calls.length, before + 1);
  state.backoff = false;
  state.denied = true;
  f.advance();
  library.syncZotero();
  await library.idle();
  assert.equal(library.zoteroStatus().import?.hiddenGroups, true);
  assert.equal((await library.notes.list(paper.id)).notes.length, 0);
  library.disconnectZotero();
  assert.equal(f.work().id, paper.id);
});

test('a newer account replaces local-only works and notes until the local copy catches up', async t => {
  const bytes = await pdf(), api = account(bytes), f = fixture(t, api.fetch), library = f.open();
  fs.writeFileSync(f.file, bytes);
  f.db.exec("INSERT INTO items VALUES(7,1,1,'LOCAL'),(8,3,1,'UNSYNCED'); INSERT INTO itemData VALUES(7,1,5); INSERT INTO itemAnnotations SELECT 8,parentItemID,type,text,comment,color,authorName,position,0 FROM itemAnnotations");
  await library.connectZotero('KEY');
  await library.idle();
  const status = await f.sync([own]);
  assert.equal(status.libraries.length, 2);
  assert.equal(f.work().title, 'Sampling in practice');
  const { id } = f.work();
  const local = f.work('LOCAL').id, notes = (await library.notes.list(id)).notes.map(n => n.id).sort();
  assert.equal(notes.length, 2);
  f.local(false);
  await f.sync();
  assert.equal(f.work().id, id);
  assert.equal(f.work().title, 'Online title');
  assert.equal(library.works.resolve(local), undefined);
  assert.equal((await library.notes.list(id)).notes.length, 1);
  f.local(true);
  f.db.exec('UPDATE libraries SET version=1');
  await f.sync();
  assert.equal(f.work().id, id);
  assert.equal(f.work().title, 'Sampling in practice');
  assert.equal(f.work('LOCAL').id, local);
  assert.deepEqual((await library.notes.list(id)).notes.map(n => n.id).sort(), notes);
  assert.equal((await library.works.list({}, papers)).total, 2);
});


test('a later bibliography fills an imported gap and a matching surname alone never links an item', async t => {
  const f = fixture(t), library = f.open();
  const [saved] = library.works.ingest([input({ doi, title: 'Existing title' })]);
  await f.sync([own]);
  assert.equal(f.work().venue, 'The proceedings');
  assert.equal(library.works.ingest([input({ doi, journal: 'Cited venue' })])[0], saved);
  f.db.exec("UPDATE itemDataValues SET value='Changed container' WHERE valueID=4");
  await f.sync();
  assert.equal(f.work().venue, 'Cited venue');
  assert.equal(f.work().title, 'Existing title');
  assert.equal(f.work().fields.booktitle, undefined);
  const [other] = library.works.ingest([input({ title: 'Different paper', author: 'Ann Hopper' })]);
  f.db.exec(`INSERT INTO items VALUES(9,1,1,'NEW');
    INSERT INTO itemDataValues VALUES(9,'Different paper');
    INSERT INTO itemData VALUES(9,1,9);
    INSERT INTO itemCreators VALUES(9,2,1,0);`);
  await f.sync();
  assert.notEqual(f.work('NEW').id, other);
});

test('disabling import between batches cancels the old selection and leaves committed work intact', async t => {
  const f = fixture(t), library = f.open();
  populate(f, 50, await pdf());
  await library.zoteroSettings(false, { libraries: [own] });
  while (!library.works.zoteroOwner(own, 'W0')) await setImmediate();
  await library.zoteroSettings(false, { libraries: [] });
  await library.idle();
  const total = (await library.works.list({}, papers)).total;
  assert.ok(total > 0 && total < 50);
  const reopened = f.open();
  assert.equal((await f.sync()).libraries[0].on, false);
  assert.equal((await reopened.works.list({}, papers)).total, total);
});

test('Z1 a partial WAL never rolls back a committed import', async t => {
  const api = account(await pdf()), f = fixture(t, api.fetch), library = f.open();
  await library.connectZotero('KEY');
  await library.idle();
  f.db.exec("PRAGMA journal_mode=WAL; INSERT INTO items VALUES(7,1,1,'LAST')");
  await f.sync([own]);
  const { id } = f.work('LAST');
  const wal = f.database + '-wal', bytes = fs.readFileSync(wal);
  try {
    fs.truncateSync(wal, bytes.length - 41);
    assert.ok((await library.zoteroSettings()).import!.problem);
    await library.idle();
    assert.equal(library.works.resolve(id), id);
  } finally { fs.writeFileSync(wal, bytes); }
});

for (const change of ['missing item type', 'missing annotation parent', 'non-attachment parent', 'missing attachment parent']) {
  test('Z1 preserve data after ' + change, async t => {
    const f = fixture(t), library = f.open();
    fs.writeFileSync(f.file, await pdf());
    await f.sync([own]);
    const { id } = f.work();
    if (change === 'missing item type') f.db.exec('DELETE FROM itemTypes WHERE itemTypeID=1');
    else if (change === 'missing attachment parent') f.db.exec('UPDATE itemAttachments SET parentItemID=NULL');
    else f.db.exec('UPDATE itemAnnotations SET parentItemID=' + (change === 'non-attachment parent' ? 1 : 999));
    await f.sync();
    assert.equal(f.work().id, id);
    assert.equal((await library.notes.list(id)).notes.length, 1);
  });
}

test('an older database hides a missing highlight and returning to the original restores the same note', async t => {
  const f = fixture(t), library = f.open();
  fs.writeFileSync(f.file, await pdf());
  f.db.exec('UPDATE version SET version=125; UPDATE libraries SET version=5');
  await f.sync([own]);
  const { id } = f.work(), [mark] = (await library.notes.list(id)).notes;
  const backup = path.join(f.dir, 'backup');
  fs.mkdirSync(backup);
  f.db.exec('DELETE FROM items WHERE itemID=3; DELETE FROM itemAnnotations; UPDATE libraries SET version=4');
  fs.copyFileSync(f.database, path.join(backup, 'zotero.sqlite'));
  f.db.exec(`INSERT INTO items VALUES(3,3,1,'MARK'); INSERT INTO itemAnnotations VALUES(3,2,1,'Test quote','Read','#ffd400',NULL,'${position}',0); UPDATE libraries SET version=5`);
  library.setZoteroDir(backup);
  await f.sync();
  assert.equal((await library.notes.list(id)).notes.length, 0);
  library.setZoteroDir(null);
  await f.sync();
  assert.equal((await library.notes.list(id)).notes[0].id, mark.id);
});

for (const synced of [false, true]) {
  test('Z1 erasing the latest local highlight is followed ' + (synced ? 'after sync' : 'without an account'), async t => {
    const f = fixture(t), library = f.open();
    fs.writeFileSync(f.file, await pdf());
    if (!synced) f.db.exec("DELETE FROM settings WHERE key='userID'");
    const prefix = synced ? own : 'local/LOCAL123';
    await f.sync([prefix]);
    const { id } = f.work('PAPER', prefix);
    assert.equal((await library.notes.list(id)).notes.length, 1);
    f.db.exec('DELETE FROM itemAnnotations; DELETE FROM items WHERE itemID=3');
    await f.sync();
    assert.equal((await library.notes.list(id)).notes.length, 0);
  });
}

test('Z2 first account sync retains selection, identities and removals', async t => {
  const f = fixture(t), library = f.open(), local = 'local/LOCAL123';
  fs.writeFileSync(f.file, await pdf());
  f.db.exec("DELETE FROM settings WHERE key='userID'; INSERT INTO items VALUES(7,1,1,'SECOND')");
  await f.sync([local]);
  const id = f.work('PAPER', local).id;
  const [note] = (await library.notes.list(id)).notes;
  library.notes.change(id, note.id, String(note.updatedAt), 'delete');
  f.advance();
  await library.notes.list(id);
  library.works.delete(f.work('SECOND', local).id, papers);
  f.db.exec("INSERT INTO settings VALUES('account','userID','7'); UPDATE itemDataValues SET value='Revised' WHERE valueID=1");
  const reopened = f.open();
  const status = await f.sync();
  assert.equal(status.libraries[0].on, true);
  assert.equal(f.work().id, id);
  assert.equal(f.work().title, 'Revised');
  assert.equal(f.work().zotero?.length, 1);
  assert.equal((await reopened.notes.list(id)).notes.length, 0);
  assert.equal((await reopened.works.list({}, papers)).total, 1);
});

for (const remove of [false, true]) {
  test('Z3 an inactive item remembers its ' + (remove ? 'deletion' : 'edited owner'), async t => {
    const f = fixture(t), library = f.open();
    f.db.exec('DELETE FROM itemData WHERE fieldID=2');
    await f.sync([own]);
    const { id } = f.work();
    library.works.edit(id, { title: 'My correction' });
    f.db.exec('INSERT INTO deletedItems VALUES(1)');
    await f.sync();
    assert.equal(library.works.get(id, papers).zotero, undefined);
    if (remove) library.works.delete(id, papers);
    f.db.exec('DELETE FROM deletedItems WHERE itemID=1');
    const again = f.open();
    await f.sync();
    assert.equal((await again.works.list({}, papers)).total, remove ? 0 : 1);
    if (!remove) assert.equal(f.work().id, id);
  });
}

test('Z4 bibliography merges retain author tags from either side', async t => {
  const library = fixture(t).open();
  const [a, b] = library.works.ingest([input({ doi }), input({ eprint: '2203.01835' })]);
  library.works.edit(a, { tags: ['mine'] });
  library.works.edit(a, { tags: [] });
  library.works.edit(b, { tags: ['mine'] });
  const [merged] = library.works.ingest([input({ doi, eprint: '2203.01835' })]);
  assert.deepEqual(library.works.get(merged, papers).tags, ['mine']);
});

function supplement(f: ReturnType<typeof fixture>, bytes: Buffer) {
  const file = path.join(path.dirname(f.file), 'supp.pdf');
  fs.writeFileSync(file, bytes);
  f.db.exec("INSERT INTO items VALUES(7,2,1,'SUPP')");
  f.db.prepare("INSERT INTO itemAttachments VALUES(7,1,2,'application/pdf',?)").run(file);
  return file;
}

test('Z5 only a replacement of the original attachment can receive the quote or its export', async t => {
  const f = fixture(t), library = f.open(), main = await pdf();
  fs.writeFileSync(f.file, main);
  supplement(f, Buffer.concat([main, Buffer.from('\n% supplement')]));
  f.db.exec('UPDATE itemAnnotations SET parentItemID=7');
  await f.sync([own]);
  const { id } = f.work();
  const [note] = (await library.notes.list(id)).notes;
  assert.equal(note.placement, null);
  assert.equal((await extractPdfAnnotations(await library.notes.annotated(id, hash(main)))).length, 0);
});

test('Z6 moving an attachment releases the old work and moves its synced notes', async t => {
  const f = fixture(t), library = f.open(), bytes = await pdf();
  fs.writeFileSync(f.file, bytes);
  f.db.exec("INSERT INTO items VALUES(8,1,1,'OTHER'); INSERT INTO itemData VALUES(8,1,5)");
  await f.sync([own]);
  f.db.exec('UPDATE itemAttachments SET parentItemID=8');
  await f.sync();
  assert.equal(f.work().pdf, null);
  assert.equal(f.work('OTHER').pdf?.hash, hash(bytes));
  assert.equal((await library.notes.list(f.work('OTHER').id)).notes.length, 1);
});

test('Z6 a trashed main attachment gives way to the supplement', async t => {
  const f = fixture(t);
  f.open();
  fs.writeFileSync(f.file, await pdf());
  const extra = await pdf('Supplement');
  supplement(f, extra);
  await f.sync([own]);
  f.db.exec('INSERT INTO deletedItems VALUES(2)');
  await f.sync();
  assert.equal(f.work().pdf?.hash, hash(extra));
});

async function lookup(library: Library, value: string) {
  library.status([input({ doi: value })], { online: false, zotero: true, start: true });
  await library.idle();
}

test('Z7 a hash opens through its remaining verified local path with import off', async t => {
  const f = fixture(t), library = f.open(), bytes = await pdf();
  const other = path.join(path.dirname(f.file), 'other.pdf');
  fs.writeFileSync(f.file, bytes);
  fs.writeFileSync(other, bytes);
  f.db.exec(`INSERT INTO items VALUES(7,2,2,'TWIN'); INSERT INTO itemDataValues VALUES(7,'10.1234/twin'); INSERT INTO itemData VALUES(6,2,7)`);
  f.db.prepare("INSERT INTO itemAttachments VALUES(7,6,2,'application/pdf',?)").run(other);
  const [, twin] = library.works.ingest([input({ doi }), input({ doi: '10.1234/twin' })]);
  await lookup(library, doi);
  await lookup(library, '10.1234/twin');
  fs.unlinkSync(f.file);
  assert.equal(library.works.pdf(twin)?.hash, hash(bytes));
  assert.equal(library.file(hash(bytes)), other);
});

for (const enabled of [false, true]) {
  test('Z8 disconnect keeps an independent local path with import ' + (enabled ? 'on' : 'off'), async t => {
    const bytes = await pdf(), api = account(bytes), f = fixture(t, api.fetch);
    f.local(false);
    const library = f.open(), other = '10.1234/twin';
    const [, twin] = library.works.ingest([input({ doi }), input({ doi: other })]);
    await library.connectZotero('KEY');
    await library.idle();
    await lookup(library, doi);
    assert.ok(library.file(hash(bytes)));
    f.db.exec("UPDATE itemDataValues SET value='10.1234/twin' WHERE valueID=2; UPDATE items SET key='LOCAL' WHERE itemID=1");
    fs.writeFileSync(f.file, bytes);
    f.local(true);
    if (enabled) await f.sync([own]);
    else await lookup(library, other);
    assert.equal(library.works.pdf(twin)?.hash, hash(bytes));
    library.disconnectZotero();
    assert.equal(library.works.pdf(twin)?.hash, hash(bytes));
    assert.equal(library.file(hash(bytes)), f.file);
  });
}

test('an account download never follows another work’s identical local file', async t => {
  const bytes = await pdf(), api = account(bytes), f = fixture(t, api.fetch), library = f.open();
  const other = '10.1234/local';
  f.db.exec(`UPDATE itemDataValues SET value='${other}' WHERE valueID=2; UPDATE items SET key='LOCAL' WHERE itemID=1`);
  fs.writeFileSync(f.file, bytes);
  const [local, remote] = library.works.ingest([input({ doi: other }), input({ doi })]);
  await lookup(library, other);
  await library.connectZotero('KEY');
  await library.idle();
  await lookup(library, doi);
  assert.equal(library.works.pdf(remote)?.hash, hash(bytes));
  const replacement = await pdf('Local only');
  fs.writeFileSync(f.file, replacement);
  assert.equal(library.works.pdf(local)?.hash, hash(replacement));
  assert.equal(library.works.pdf(remote)?.hash, hash(bytes));
  assert.deepEqual(fs.readFileSync(library.file(hash(bytes))!), bytes);
});

test('a phase 1 local lookup acquires its attachment path when imported', async t => {
  const f = fixture(t), first = f.open(), bytes = await pdf();
  fs.writeFileSync(f.file, bytes);
  const [id] = first.works.ingest([input({ doi })]);
  await lookup(first, doi);
  assert.equal(first.works.pdf(id)?.hash, hash(bytes));
  const db = new DatabaseSync(path.join(f.dir, 'library.sqlite'));
  for (const table of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'zotero_%'").all()) {
    db.exec('DROP TABLE ' + table.name);
  }
  db.close();
  const upgraded = f.open();
  await f.sync([own]);
  assert.equal(f.work().id, id);
  f.db.exec('INSERT INTO deletedItems VALUES(2)');
  await f.sync();
  assert.equal(upgraded.works.pdf(id), null);
});

for (const race of [false, true]) {
  test('a supplement gives way to a main PDF ' + (race ? 'replaced during inspection' : 'that arrives later'), async t => {
    const f = fixture(t), library = f.open();
    const extra = await pdf('Supplement'), main = await pdf('Main'), path = supplement(f, extra);
    let changed = false;
    if (race) {
      fs.writeFileSync(f.file, await pdf('Old'));
      const post = Worker.prototype.postMessage;
      t.mock.method(Worker.prototype, 'postMessage', function (this: Worker, message: {file?: string}) {
        if (message.file === path && !changed) {
          fs.writeFileSync(f.file, main);
          changed = true;
        }
        post.call(this, message);
      });
    }
    await library.zoteroSettings(false, { libraries: [own] });
    await library.idle();
    assert.equal(changed, race);
    assert.equal(f.work().pdf?.hash, hash(extra));
    if (!race) fs.writeFileSync(f.file, main);
    assert.equal((await f.sync()).last?.waiting, 0);
    assert.equal(f.work().pdf?.hash, hash(main));
    assert.equal((await library.notes.list(f.work().id)).notes[0].pdfHash, hash(main));
    f.open();
    await f.sync();
    assert.equal(f.work().pdf?.hash, hash(main));
  });
}

test('Z9 a newer schema can add but cannot drop known fields, tags or annotations', async t => {
  const f = fixture(t), library = f.open();
  fs.writeFileSync(f.file, await pdf());
  await f.sync([own]);
  const work = f.work();
  f.db.exec("UPDATE version SET version=134; DELETE FROM itemData; DELETE FROM itemTags; DELETE FROM collectionItems; UPDATE itemAnnotations SET comment='Unknown'; INSERT INTO items VALUES(7,1,1,'NEW')");
  await f.sync();
  assert.equal(f.work().title, work.title);
  assert.deepEqual(f.work().tags, work.tags);
  assert.equal((await library.notes.list(work.id)).notes[0].comment, 'Read');
  assert.ok(f.work('NEW'));
});

test('an EPUB annotation arriving before its parent does not block a new account or a later title', async t => {
  const api = account(await pdf()), f = fixture(t, api.fetch), library = f.open();
  f.local(false);
  const addBook = (id: string) => api.state.items.push(
    { key: 'A' + id, itemType: 'annotation', parentItem: id, annotationType: 'highlight', annotationPosition: '{"type":"FragmentSelector","value":"epubcfi(/6/2)"}' },
    { key: id, itemType: 'attachment', parentItem: 'PAPER', contentType: 'application/epub+zip' });
  addBook('EPUB1');
  await library.connectZotero('KEY');
  await library.idle();
  assert.equal((await f.sync([own])).last?.waiting, 1);
  addBook('EPUB2');
  api.state.items[0].title = 'A new title';
  api.state.version++;
  library.syncZotero();
  await library.idle();
  assert.equal(f.work().title, 'A new title');
  const status = await f.sync();
  assert.equal(status.last?.waiting, 1);
  assert.equal(status.last?.unsupported, 0);
  assert.equal(status.libraries.find(l => l.id === own)?.annotations, 1);
});

test('Z10 malformed positions preserve both previously placed fragments', async t => {
  const f = fixture(t), library = f.open();
  fs.writeFileSync(f.file, await pdf());
  f.db.prepare('UPDATE itemAnnotations SET position=?').run(JSON.stringify({ ...JSON.parse(position), nextPageRects: [[120, 100, 230, 200]] }));
  await f.sync([own]);
  const { id } = f.work();
  assert.equal((await library.notes.list(id)).notes.length, 2);
  const original = (await library.notes.list(id)).notes;
  for (const [i, value] of [
    { pageIndex: 1, rects: null },
    { pageIndex: 0, rects: [[100,200,100,200]] },
    { ...JSON.parse(position), nextPageRects: [[120,100,120,100]] },
  ].entries()) {
    f.db.prepare("UPDATE itemAnnotations SET position=?, comment='Unreadable'").run(JSON.stringify(value));
    f.db.prepare("UPDATE itemDataValues SET value=? WHERE valueID=1").run('Update ' + i);
    assert.equal((await f.sync()).last?.unsupported, 1);
    assert.equal(f.work().title, 'Update ' + i);
    assert.deepEqual((await library.notes.list(id)).notes, original);
  }
  f.db.prepare('UPDATE itemAnnotations SET position=?').run(position);
  await f.sync();
  assert.equal((await library.notes.list(id)).notes.length, 1);
});

test('Z10 incomplete incremental updates preserve the previous note and allow other changes', async t => {
  const bytes = await pdf(), api = account(bytes), f = fixture(t, api.fetch);
  f.local(false);
  const library = f.open();
  await library.connectZotero('KEY');
  await library.idle();
  await f.sync([own]);
  await lookup(library, doi);
  const { id } = f.work();
  assert.equal((await library.notes.list(id)).notes.length, 1);
  delete api.state.items[2].parentItem;
  api.state.items[0].title = 'Valid change';
  api.state.version++;
  library.syncZotero();
  await library.idle();
  assert.equal((await library.notes.list(id)).notes.length, 1);
  assert.equal(library.zoteroStatus().account?.problem, null);
  assert.equal(f.work().title, 'Valid change');
});

for (const via of ['settings', 'lookup']) {
  test('Z11 a partial download finishes without changing the database before ' + via, async t => {
    const f = fixture(t), library = f.open();
    fs.writeFileSync(f.file, '');
    assert.equal((await f.sync([own])).last?.waiting, 1);
    fs.writeFileSync(f.file, await pdf());
    if (via === 'lookup') await lookup(library, doi);
    else await f.sync();
    assert.equal((await library.notes.list(f.work().id)).notes.length, 1);
  });
}

test('Z12 matching uploaded bytes place account annotations without transferring ownership', async t => {
  const bytes = await pdf(), api = account(bytes), f = fixture(t, api.fetch);
  f.local(false);
  const library = f.open();
  const [work] = library.works.ingest([input({ doi })]);
  fs.writeFileSync(f.file, bytes);
  library.attachWorkPdf(work, f.file, hash(bytes));
  await library.connectZotero('KEY');
  await library.idle();
  assert.equal((await f.sync([own])).last?.waiting, 0);
  assert.equal((await library.notes.list(work)).notes.length, 1);
  assert.equal(f.work().pdf?.source, 'author');
  assert.ok(!api.state.calls.some(url => url.endsWith('/file')));
});

test('Z13 an equal account version cannot replace the last local reading', async t => {
  const bytes = await pdf(), api = account(bytes), f = fixture(t, api.fetch), library = f.open();
  f.db.exec('UPDATE libraries SET version=1');
  fs.writeFileSync(f.file, bytes);
  await library.connectZotero('KEY');
  await library.idle();
  await f.sync([own]);
  f.local(false);
  await f.sync();
  assert.deepEqual(f.work().tags, ['Manual']);
  assert.equal(f.work().collections.length, 1);
  f.local(true);
  await f.sync();
  f.db.exec('INSERT INTO deletedItems VALUES(1)');
  await f.sync();
  assert.equal((await library.works.list({}, papers)).total, 0);
  f.local(false);
  const again = f.open();
  await f.sync();
  assert.equal((await again.works.list({}, papers)).total, 0);
});

test('Z14 a path changing back to rejected bytes cannot restore its link', async t => {
  const f = fixture(t), library = f.open(), a = await pdf(), b = await pdf('Replacement');
  fs.writeFileSync(f.file, a);
  await f.sync([own]);
  library.remove(input({ doi }));
  fs.writeFileSync(f.file, b);
  f.db.exec("UPDATE itemAnnotations SET comment='Modified'");
  await f.sync();
  assert.equal(f.work().pdf?.hash, hash(b));
  fs.writeFileSync(f.file, a);
  assert.equal(f.work().pdf, null);
  assert.equal(f.work().pdf, null);
});

test('Z15 failing cache backfill settles until retry', async t => {
  const api = account(await pdf()), f = fixture(t, api.fetch);
  f.local(false);
  api.state.broken = '/users/7/items';
  new AccountStore(f.dir).save({ userID: 7, key: 'KEY', username: 'User', savedAt: 1 });
  fs.writeFileSync(path.join(f.dir, 'zotero-account-items.json'), JSON.stringify({ userID: 7, synced: 12,
    libraries: [{ prefix: own, name: null, items: {}, files: {}, version: 1 }] }));
  const library = f.open();
  await library.zoteroSettings();
  await library.idle();
  const count = api.state.calls.length;
  const poll = await library.zoteroSettings();
  await library.idle();
  assert.equal(api.state.calls.length, count);
  assert.equal(poll.account?.syncing, false);
  assert.equal(poll.account?.problem, 'unreachable');
  api.state.broken = '';
  await library.zoteroSettings(true);
  await library.idle();
  assert.equal((await library.zoteroSettings()).account?.problem, null);
});

test('Z16 removing a primary item immediately applies the surviving metadata', async t => {
  const f = fixture(t);
  f.open();
  f.db.exec("INSERT INTO items VALUES(8,1,1,'OTHER'); INSERT INTO itemData VALUES(8,1,5),(8,2,2)");
  await f.sync([own]);
  const { id } = f.work();
  f.db.exec('INSERT INTO deletedItems VALUES(1)');
  await f.sync();
  const other = f.work('OTHER');
  assert.equal(other.id, id);
  assert.equal(other.title, 'Group paper');
  assert.ok(!other.venue);
});

test('Z17 a listed group excluded by the key is reported', async t => {
  const api = account(await pdf()), f = fixture(t, async (url, init) => {
    if (url.endsWith('/keys/current')) return Response.json({ userID: 7, access: { groups: { 9: { library: true } } } });
    if (url.includes('/users/7/groups?')) return Response.json([{ id: 9 }, { id: 12 }], { headers: { 'total-results': '2' } });
    return api.fetch(url, init);
  });
  f.local(false);
  const library = f.open();
  await library.connectZotero('KEY');
  await library.idle();
  assert.equal((await library.zoteroSettings()).import?.hiddenGroups, true);
});

test('Z18 unchanged account sync persists time without rewriting the cache', async t => {
  const api = account(await pdf()), f = fixture(t, api.fetch);
  f.local(false);
  const library = f.open();
  await library.connectZotero('KEY');
  await library.idle();
  const file = path.join(f.dir, 'zotero-account-items.json');
  fs.utimesSync(file, 100, 100);
  const before = fs.statSync(file).mtimeMs;
  f.advance();
  library.syncZotero();
  await library.idle();
  assert.equal(fs.statSync(file).mtimeMs, before);
  assert.equal((await f.open().zoteroSettings()).account?.synced, library.now);
});

test('Z19 restoring a deleted synced note includes intervening changes', async t => {
  const f = fixture(t), library = f.open();
  fs.writeFileSync(f.file, await pdf());
  await f.sync([own]);
  const { id } = f.work(), [note] = (await library.notes.list(id)).notes;
  const removed = library.notes.change(id, note.id, String(note.updatedAt), 'delete');
  f.db.exec("UPDATE itemAnnotations SET comment='Changed while deleted'");
  await f.sync();
  library.notes.change(id, note.id, String(removed.updatedAt), 'restore');
  await library.idle();
  assert.equal((await library.notes.list(id)).notes[0].comment, 'Changed while deleted');
});

test('undo after a Zotero attachment move restores the note on its new work', async t => {
  const f = fixture(t), library = f.open();
  fs.writeFileSync(f.file, await pdf());
  f.db.exec("INSERT INTO items VALUES(8,1,1,'OTHER'); INSERT INTO itemData VALUES(8,1,5)");
  await f.sync([own]);
  const { id } = f.work(), [note] = (await library.notes.list(id)).notes;
  const undo = library.notes.change(id, note.id, String(note.updatedAt), 'delete');
  f.db.exec("UPDATE itemAttachments SET parentItemID=8; UPDATE itemAnnotations SET comment='Moved'");
  await f.sync();
  const reopened = f.open();
  await f.sync();
  reopened.notes.change(id, note.id, String(undo.updatedAt), 'restore');
  assert.deepEqual((await reopened.notes.list(id)).notes, []);
  const [moved] = (await reopened.notes.list(f.work('OTHER').id)).notes;
  assert.equal(moved?.id, note.id);
  assert.equal(moved.comment, 'Moved');
});

test('Z2 merging local and account identities keeps ignored keys and deleted notes on both sides', async t => {
  const bytes = await pdf(), api = account(bytes), f = fixture(t, api.fetch);
  f.local(false);
  const library = f.open();
  await library.connectZotero('KEY');
  await library.idle();
  await f.sync([own]);
  await lookup(library, doi);
  const { id } = f.work();
  const [online] = (await library.notes.list(id)).notes;
  library.notes.change(id, online.id, String(online.updatedAt), 'delete');
  f.advance();
  await library.notes.list(id);
  f.local(true);
  fs.writeFileSync(f.file, bytes);
  f.db.exec("DELETE FROM settings WHERE key='userID'; UPDATE libraries SET version=1");
  await f.sync(['local/LOCAL123', own]);
  assert.equal((await library.notes.list(id)).notes.length, 1);
  f.db.exec("INSERT INTO settings VALUES('account','userID','7')");
  await f.sync();
  assert.equal(f.work().zotero?.length, 1);
  assert.equal((await library.notes.list(id)).notes.length, 0);
  assert.equal((await library.works.list({}, papers)).total, 1);
});

for (const disposition of ['untouched', 'ignored', 'cited', 'expired']) {
  test('first sync reconciles two title-only imports when the local work is ' + disposition, async t => {
    const bytes = await pdf(), api = account(bytes), f = fixture(t, api.fetch), library = f.open();
    const local = 'local/LOCAL123';
    f.db.exec("DELETE FROM settings WHERE key='userID'; DELETE FROM itemData WHERE fieldID=2; DELETE FROM itemCreators; UPDATE libraries SET version=1");
    fs.writeFileSync(f.file, bytes);
    await f.sync([local]);
    const id = f.work('PAPER', local).id;
    if (disposition === 'ignored') library.works.delete(id, papers);
    if (disposition === 'cited') library.imports.current = async () => ({ ...papers, cited: new Map([[id, [{ id: 'p', name: 'Paper', keys: ['sample'] }]]]) });
    api.state.items[0] = { key: 'PAPER', itemType: 'journalArticle', title: 'Sampling in practice', tags: [{ tag: 'Web' }] };
    await library.connectZotero('KEY');
    await library.idle();
    await f.sync([local, own]);
    const accountId = f.work().id;
    assert.notEqual(accountId, id);
    f.db.exec("INSERT INTO settings VALUES('account','userID','7'); UPDATE version SET version=134");
    await f.sync();
    if (disposition !== 'ignored') assert.equal(library.works.resolve(id), id);
    assert.equal(f.work().id, accountId);
    if (disposition === 'expired') {
      const [note] = (await library.notes.list(id)).notes;
      library.notes.change(id, note.id, String(note.updatedAt), 'delete');
      f.advance();
    }
    f.db.exec('UPDATE version SET version=133');
    await f.sync();
    assert.equal((await library.works.list({}, papers)).total, disposition === 'ignored' ? 0 : disposition === 'cited' ? 2 : 1);
    assert.equal(library.works.resolve(id), disposition === 'cited' ? id : undefined);
    if (disposition !== 'ignored') {
      assert.equal(f.work().id, accountId);
      assert.equal(f.work().pdf?.hash, hash(bytes));
      assert.equal((await library.notes.list(accountId)).notes.length, disposition === 'expired' ? 0 : 1);
    }
  });
}

test('a pending account deletion and an edited local counterpart both survive first sync', async t => {
  const bytes = await pdf(), api = account(bytes), f = fixture(t, api.fetch);
  f.local(false);
  const library = f.open();
  await library.connectZotero('KEY');
  await library.idle();
  await f.sync([own]);
  await lookup(library, doi);
  const { id } = f.work(), [online] = (await library.notes.list(id)).notes;
  const undo = library.notes.change(id, online.id, String(online.updatedAt), 'delete');
  f.local(true);
  fs.writeFileSync(f.file, bytes);
  f.db.exec("DELETE FROM settings WHERE key='userID'; UPDATE libraries SET version=1");
  await f.sync(['local/LOCAL123', own]);
  const [local] = (await library.notes.list(id)).notes;
  library.notes.change(id, local.id, String(local.updatedAt), 'edit', { comment: 'Mine' });
  f.db.exec("INSERT INTO settings VALUES('account','userID','7')");
  await f.sync();
  library.notes.change(id, online.id, String(undo.updatedAt), 'restore');
  const { notes } = await library.notes.list(id);
  assert.equal(notes.find(n => n.id === local.id)?.comment, 'Mine');
  assert.equal(notes.find(n => n.id === online.id)?.comment, 'Read');
});

test('Z2 a phase 2 library upgrades active links and existing note identities in place', async t => {
  const f = fixture(t), original = f.open();
  fs.writeFileSync(f.file, await pdf());
  await f.sync([own]);
  const { id } = f.work();
  const [note] = (await original.notes.list(id)).notes;
  const db = new DatabaseSync(path.join(f.dir, 'library.sqlite'));
  db.exec(`DROP VIEW work_pdfs; DROP VIEW zotero_attachments;
    DROP INDEX zotero_by_doi; DROP INDEX zotero_by_arxiv;
    ALTER TABLE zotero_items DROP COLUMN doi; ALTER TABLE zotero_items DROP COLUMN arxiv;
    ALTER TABLE zotero_items DROP COLUMN eligible; ALTER TABLE zotero_items DROP COLUMN active;
    ALTER TABLE zotero_notes DROP COLUMN attachment;
    DROP TABLE zotero_files`);
  db.close();
  const reopened = f.open();
  await f.sync();
  assert.equal(f.work().id, id);
  assert.equal(f.work().zotero?.length, 1);
  assert.deepEqual((await reopened.notes.list(id)).notes, [note]);
});

test('Z5 separate attachments with identical bytes keep their own highlights', async t => {
  const f = fixture(t), library = f.open(), bytes = await pdf();
  fs.writeFileSync(f.file, bytes);
  supplement(f, bytes);
  f.db.exec('UPDATE itemAnnotations SET parentItemID=7');
  await f.sync([own]);
  const { id } = f.work();
  assert.equal((await library.notes.list(id)).notes[0].placement, null);
  assert.equal((await extractPdfAnnotations(await library.notes.annotated(id, hash(bytes)))).length, 0);
  fs.unlinkSync(f.file);
  const [note] = (await library.notes.list(id)).notes;
  assert.equal(note.placement, undefined);
  const findings: unknown[] = [];
  const checks = { get: () => undefined, set: (_: string, __: string, finding: unknown) => findings.push(finding) } as unknown as CitationChecks;
  const use = async () => authorEvidence(checks, [{ id: 's', sentence: 'A claim', keys: ['a'], file: 'main.tex', line: 1, section: null, findings: {} }],
    [input(f.work().fields)], library, { id: 's', key: 'a', noteId: note.id, noteUpdatedAt: note.updatedAt, pdfHash: hash(bytes), verdict: 'supported' },
    await library.notes.locate(note.id, hash(bytes)));
  await use();
  assert.equal(findings.length, 1);
  fs.writeFileSync(f.file, bytes);
  assert.equal((await library.notes.list(id)).notes[0].placement, null);
  await assert.rejects(use(), /different PDF/);
  assert.equal(findings.length, 1);
  f.db.exec('INSERT INTO deletedItems VALUES(2)');
  await f.sync();
  assert.equal((await library.notes.list(id)).notes[0].placement, undefined);
  assert.equal((await extractPdfAnnotations(await library.notes.annotated(id, hash(bytes)))).length, 1);
  // Another attachment with the same bytes takes over while the export runs.
  const exporting = library.notes.annotated(id, hash(bytes)), selected = library.selectedPdf(id)!;
  t.mock.method(library, 'selectedPdf', () => ({ ...selected, attachment: own + '/PDF1' }));
  await assert.rejects(exporting, /no longer linked/);
});

test('Z8 a local copy supports a previously downloaded link to the same work', async t => {
  const bytes = await pdf(), api = account(bytes), f = fixture(t, api.fetch);
  f.local(false);
  const library = f.open();
  await library.connectZotero('KEY');
  await library.idle();
  await f.sync([own]);
  await lookup(library, doi);
  assert.equal(f.work().pdf?.hash, hash(bytes));
  fs.writeFileSync(f.file, bytes);
  f.db.exec('UPDATE libraries SET version=1');
  f.local(true);
  await f.sync();
  library.disconnectZotero();
  assert.equal(f.work().pdf?.hash, hash(bytes));
  assert.equal(library.file(hash(bytes)), f.file);
});

test('Z13 stale account data cannot return a removed local field, tag or mark', async t => {
  const bytes = await pdf(), api = account(bytes), f = fixture(t, api.fetch), library = f.open();
  f.db.exec('UPDATE libraries SET version=1');
  fs.writeFileSync(f.file, bytes);
  await library.connectZotero('KEY');
  await library.idle();
  await f.sync([own]);
  const { id } = f.work();
  f.db.exec("DELETE FROM itemData WHERE fieldID=3; DELETE FROM itemTags; INSERT INTO deletedItems VALUES(3)");
  await f.sync();
  f.local(false);
  await f.sync();
  assert.equal(f.work().year, null);
  assert.ok(!f.work().tags.includes('Manual'));
  assert.equal((await library.notes.list(id)).notes.length, 0);
});

test('Z10 a dangling account parent cannot displace a previously live annotation', async t => {
  const bytes = await pdf(), api = account(bytes), f = fixture(t, api.fetch);
  f.local(false);
  const library = f.open();
  await library.connectZotero('KEY');
  await library.idle();
  await f.sync([own]);
  await lookup(library, doi);
  const { id } = f.work();
  api.state.items[2].parentItem = 'UNKNOWN';
  api.state.version++;
  library.syncZotero();
  await library.idle();
  assert.equal((await library.notes.list(id)).notes.length, 1);
  api.state.items[2].parentItem = 'PDF1';
  api.state.items[2].annotationComment = 'Fixed';
  api.state.version++;
  library.syncZotero();
  await library.idle();
  assert.equal((await library.notes.list(id)).notes[0].comment, 'Fixed');
});

async function measure(run: () => Promise<unknown>) {
  const start = performance.now();
  let last = start, longest = 0, peak = process.memoryUsage.rss();
  const tick = () => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
    peak = Math.max(peak, process.memoryUsage.rss());
  };
  const timer = setInterval(tick, 1);
  try { await run(); }
  finally { clearInterval(timer); }
  tick();
  return `${(last - start).toFixed(1)} ms, longest timer gap ${longest.toFixed(1)} ms, peak RSS ${(peak / 1024 ** 2).toFixed(1)} MiB`;
}

test('incremental Zotero reads limit PDF bytes to changed files and missing page geometry', { timeout: 180000 }, async t => {
  const f = fixture(t), large = Boolean(process.env.PAPILOT_IMPORT_BENCHMARK), n = large ? 1000 : 8;
  let library = f.open();
  const bytes = await pdf('Test quote', large ? 1024 ** 2 : 8192);
  populate(f, n, bytes);
  // Half the files start without marks. Both paths hash the complete file.
  f.db.exec('DELETE FROM itemAnnotations WHERE itemID%8 IN (2,3); DELETE FROM items WHERE itemTypeID=3 AND itemID%8 IN (2,3)');
  const reads = t.mock.method(Worker.prototype, 'postMessage');
  const opens = t.mock.method(fs, 'openSync');
  const pathOf = (i: number) => path.join(path.dirname(f.file), i + '.pdf');
  const size = (i: number) => fs.statSync(pathOf(i)).size;
  function measured() {
    // The worker consumes all bytes of each generated, valid PDF. Also
    // guard against shifting a rehash over to the main thread.
    const paths = reads.mock.calls.map(c => c.arguments[0]?.file as string).filter(Boolean);
    assert.deepEqual(opens.mock.calls.filter(c => String(c.arguments[0]).endsWith('.pdf')), []);
    reads.mock.resetCalls();
    opens.mock.resetCalls();
    return paths.reduce((total, file) => total + fs.statSync(file).size, 0);
  }
  await f.sync([own]);
  const initial = measured();
  assert.equal(initial, Array.from({ length: n }, (_, i) => size(i)).reduce((a, b) => a + b));
  const mark = JSON.stringify({ ...JSON.parse(position), pageIndex: 1 });
  f.db.exec("INSERT INTO items VALUES(50,3,1,'NEW')");
  f.db.prepare("INSERT INTO itemAnnotations VALUES(50,101,1,'New','First','#ffd400',NULL,?,0)").run(mark);
  const highlighted = await measure(() => f.sync());
  const highlight = measured();
  f.db.exec("UPDATE itemDataValues SET value='Title changed' WHERE valueID=100");
  await f.sync();
  const title = measured();
  t.diagnostic(`${n} attachments: initial ${initial} bytes, one new highlight ${highlight} bytes (${highlighted}), title change ${title} bytes`);
  assert.equal(highlight, size(0));
  assert.equal(title, 0);
  assert.equal(f.work('W0').title, 'Title changed');
  f.db.exec("UPDATE itemAnnotations SET comment='Revised' WHERE itemID=50");
  library = f.open();
  await f.sync();
  assert.equal(measured(), 0, 'cache survives restart and comment changes');
  assert.ok((await library.notes.list(f.work('W0').id)).notes.some(n => n.comment === 'Revised'));
  f.db.prepare('UPDATE itemAnnotations SET position=? WHERE itemID=50').run(JSON.stringify({ ...JSON.parse(position), pageIndex: 3 }));
  await f.sync();
  assert.equal(measured(), size(0));
  assert.ok((await library.notes.list(f.work('W0').id)).notes.some(n => n.page === 3));
  const changed = await pdf('Replaced');
  fs.writeFileSync(pathOf(1), changed);
  opens.mock.resetCalls();
  f.db.exec("UPDATE itemDataValues SET value='Changed again' WHERE valueID=100");
  await f.sync();
  assert.equal(measured(), changed.length);
  assert.equal(f.work('W1').pdf?.hash, hash(changed));
});

test('successive PDF links place only the waiting annotations without reimporting works', { timeout: 180000 }, async t => {
  const large = process.env.PAPILOT_IMPORT_BENCHMARK, n = large ? 5000 : 48, count = large ? 200 : 8;
  const bytes = await pdf(), file = (i: number) => Buffer.concat([bytes, Buffer.from('\n% ' + i)]);
  const web: WebLibrary = { ...emptyLibrary(own, null), version: 1 };
  for (let i = 0; i < n; i++) {
    web.items['W' + i] = zoteroRecord('journalArticle', { title: 'Paper ' + i, DOI: '10.1234/work' + i }, [], [], []);
    web.files['F' + i] = { parent: 'W' + i, name: i + '.pdf', md5: md5(file(i)) };
    web.annotations['N' + i] = { parent: 'F' + i, type: 'highlight', position, comment: 'Comment ' + i };
  }
  let downloads = 0;
  const f = fixture(t, async url => {
    const index = url.match(/\/items\/F(\d+)\/file$/)?.[1];
    if (!index) throw new Error('Unexpected request ' + url);
    downloads++;
    return new Response(new Uint8Array(file(Number(index))));
  });
  f.local(false);
  const store = new AccountStore(f.dir);
  store.save({ userID: 7, key: 'KEY', username: 'User', savedAt: 1 });
  store.saveCache({ userID: 7, libraries: [web], synced: 123456 });
  const library = f.open();
  assert.equal((await f.sync([own])).last?.waiting, n);
  const items = t.mock.method(library.works, 'importItem');
  const inputs = Array.from({ length: count }, (_, i) => ({ ...input({ doi: '10.1234/work' + i }), id: 'entry' + i }));
  const elapsed = await measure(async () => {
    library.status(inputs, { online: false, zotero: true, start: true, poll: true });
    await library.idle();
  });
  t.diagnostic(`${count} links among ${n} works: ${elapsed}, ${items.mock.callCount()} work imports`);
  assert.equal(downloads, count);
  assert.equal(items.mock.callCount(), 0);
  const status = (await library.zoteroSettings()).import!;
  assert.equal(status.last?.waiting, n - count);
  assert.equal(status.last?.works, n);
  assert.equal(status.last?.notes, count);
  assert.equal((await library.notes.list(f.work('W' + (count - 1)).id)).notes[0].comment, 'Comment ' + (count - 1));
  const uploaded = file(count);
  fs.writeFileSync(f.file, uploaded);
  library.attachWorkPdf(f.work('W' + count).id, f.file, hash(uploaded));
  await library.idle();
  assert.equal(items.mock.callCount(), 0);
  assert.equal((await library.notes.list(f.work('W' + count).id)).notes.length, 1);
  assert.equal((await library.zoteroSettings()).import!.last?.waiting, n - count - 1);
});

test('deletions in a newer account remove a local highlight even when the folder never returns', async t => {
  const bytes = await pdf(), api = account(bytes), f = fixture(t, api.fetch), library = f.open();
  api.state.version = 8;
  api.state.items.splice(2, 1);
  f.db.exec('UPDATE libraries SET version=7');
  fs.writeFileSync(f.file, bytes);
  await library.connectZotero('KEY');
  await library.idle();
  await f.sync([own]);
  const { id } = f.work();
  assert.equal((await library.notes.list(id)).notes.length, 1);
  f.local(false);
  await f.sync();
  assert.equal((await library.notes.list(id)).notes.length, 0);
  const reopened = f.open();
  await f.sync();
  assert.equal((await reopened.notes.list(id)).notes.length, 0);
});

test('an interrupted first local reading already excludes an older account', async t => {
  const bytes = await pdf(), api = account(bytes), f = fixture(t, api.fetch), library = f.open();
  fs.writeFileSync(f.file, bytes);
  f.db.exec('UPDATE libraries SET version=20');
  await library.connectZotero('KEY');
  await library.idle();
  await library.zoteroSettings(false, { libraries: [own] });
  while (!library.works.zoteroOwner(own, 'PAPER')) await setImmediate();
  f.local(false);
  await f.sync();
  f.open();
  await f.sync();
  assert.equal(f.work().title, 'Sampling in practice');
  assert.deepEqual(f.work().tags, ['Manual']);
  assert.equal(f.work().collections.length, 1);
});

for (const change of ['disabled', 'restored', 'restart']) {
  test('delayed account PDF applies pending comments after ' + change, async t => {
    const api = account(await pdf()), f = fixture(t, api.fetch);
    f.local(false);
    let library = f.open();
    await library.connectZotero('KEY');
    await library.idle();
    await f.sync([own]);
    await lookup(library, doi);
    const { id } = f.work(), [mark] = (await library.notes.list(id)).notes;
    if (change === 'restored') {
      api.state.deleted = ['MARK'];
      api.state.version++;
      library.syncZotero();
      await library.idle();
      assert.equal((await library.notes.list(id)).notes.length, 0);
      api.state.deleted = [];
    }
    if (change === 'restart') fs.unlinkSync(library.file(mark.pdfHash)!);
    else library.setUseZotero(false);
    api.state.items[2].annotationComment = 'Revised';
    api.state.version++;
    library.syncZotero();
    await library.idle();
    if (change === 'restart') library = f.open();
    else library.setUseZotero(true);
    await f.sync();
    await lookup(library, doi);
    const [updated] = (await library.notes.list(id)).notes;
    assert.equal(updated?.comment, 'Revised');
    assert.equal(updated.id, mark.id);
    assert.equal((await f.sync()).last!.waiting, 0);
  });
}

for (const table of ['itemDataValues', 'tags', 'creators', 'creatorTypes', 'fields']) {
  test('a dangling ' + table + ' reference protects only the affected work', async t => {
    const f = fixture(t);
    f.open();
    f.db.exec("INSERT INTO items VALUES(7,1,1,'GOOD'); INSERT INTO itemData VALUES(7,3,3);");
    await f.sync([own]);
    const before = f.work();
    f.db.exec(`DELETE FROM ${table} WHERE rowid=1; UPDATE itemDataValues SET value='2025' WHERE valueID=3`);
    await f.sync();
    assert.equal(f.work().title, before.title);
    assert.equal(f.work().year, before.year);
    assert.deepEqual(f.work().authors, before.authors);
    assert.deepEqual(f.work().tags, before.tags);
    assert.equal(f.work('GOOD').year, 2025);
  });
}

test('a title edit leaves unchanged attachment registrations and note links untouched', async t => {
  const f = fixture(t);
  f.open();
  fs.writeFileSync(f.file, await pdf());
  await f.sync([own]);
  const db = new DatabaseSync(path.join(f.dir, 'library.sqlite'));
  try {
    db.exec('CREATE TABLE written(name TEXT)');
    for (const table of ['zotero_items', 'zotero_files', 'zotero_notes', 'files']) {
      for (const action of ['INSERT', 'UPDATE']) {
        db.exec(`CREATE TRIGGER log_${table}_${action} AFTER ${action} ON ${table}
          BEGIN INSERT INTO written VALUES('${table}'); END`);
      }
    }
    f.db.exec("UPDATE itemDataValues SET value='Changed title' WHERE valueID=1");
    await f.sync();
    assert.equal(f.work().title, 'Changed title');
    assert.deepEqual(db.prepare('SELECT name FROM written').all().map(r => r.name), []);
  } finally { db.close(); }
});
