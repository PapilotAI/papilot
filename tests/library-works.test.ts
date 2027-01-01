import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after, type TestContext } from 'node:test';
import fastify from 'fastify';
import { PDFDocument } from 'pdf-lib';
import { atomicWriteAsync } from '../engine/src/core/files.ts';
import { Library, type LibraryInput } from '../src/server/library.ts';
import { LibraryIndex } from '../src/server/library-index.ts';
import { Manuscripts } from '../src/server/manuscript.ts';
import { familyNames, readable } from '../src/library-text.ts';
import { registerLibraryWorkRoutes } from '../src/server/library-routes.ts';
import type { LibraryPapers } from '../src/server/library-works.ts';
import { libraryReport } from '../src/server/references.ts';

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-works-'));
  const file = path.join(dir, 'library.sqlite');
  let library: Library | undefined, now = 1000;
  const open = (clock = () => ++now) => {
    library?.stop();
    return library = new Library(dir, { now: clock, findZotero: () => null, snapshots: { run: async () => { throw new Error('unused'); } } });
  };
  t.after(() => { library?.stop(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const current: LibraryPapers = {
    papers: new Map(['a', 'b'].map(id => [id, { id, name: id.toUpperCase() }])), cited: new Map(), unavailable: [],
  };
  return { dir, file, open, current };
}

const entry = (fields: Record<string, string>, key = 'k'): LibraryInput => ({ id: 'refs.bib#' + key, key, type: 'article', fields });
const doi = '10.1234/abc', arxiv = '2301.12345';

const common = { title: 'Introduction to Discrete Mathematics', year: '2020' };
const adams = entry({ ...common, author: 'Adams, Ann' }, 'adams');
const baker = entry({ ...common, author: 'Bob Baker' }, 'baker');
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

function routes(t: TestContext) {
  const { current, open } = fixture(t), shelf = open(), app = fastify();
  registerLibraryWorkRoutes(app, () => shelf, async () => current);
  t.after(() => app.close());
  const send = (url: string, payload?: object, method: 'POST' | 'GET' | 'PATCH' | 'DELETE' = payload ? 'POST' : 'GET') =>
    app.inject({ method, url: '/api/library/' + url, payload });
  return { current, shelf, works: shelf.works, send };
}

test('nested collections support same names, safe moves, partial filing and optional trash with citation protection', async t => {
  const { works, current, send } = routes(t);
  const [a, b, c] = works.ingest([adams, baker, entry({ doi })]);
  const top = (await send('collections', { name: 'A', workIds: [a] })).json();
  const child = (await send('collections', { name: 'A', parentId: top.id })).json();
  const leaf = (await send('collections', { name: 'B', parentId: child.id })).json();
  assert.equal((await send('collections/' + top.id, { parentId: leaf.id }, 'PATCH')).statusCode, 400);
  assert.equal((await send('collections/' + child.id, { parentId: child.id }, 'PATCH')).statusCode, 400);
  assert.deepEqual((await send('collections/' + leaf.id, { parentId: top.id, name: 'C' }, 'PATCH')).json(),
    { id: leaf.id, name: 'C', parentId: top.id });
  const stale = await send('collections/' + leaf.id, { name: 'D', was: 'B' }, 'PATCH');
  assert.deepEqual([stale.statusCode, stale.json().code], [409, 'COLLECTION_CHANGED']);
  assert.equal((await send('collections/' + leaf.id, { name: 'D', was: 'C' }, 'PATCH')).json().name, 'D');
  assert.equal((await send('works/collections', { workIds: [b], add: [child.id, 'missing'] })).statusCode, 404);
  assert.deepEqual(works.get(b, current).collections, []);
  const result = (await send('works/collections', { workIds: [b, c, 'unknown', b], add: [child.id, leaf.id] })).json();
  assert.deepEqual(result.updated, [b, c]);
  assert.equal(result.failed[0].id, 'unknown');
  const url = 'works?collectionId=' + top.id;
  assert.equal((await send(url)).json().total, 1);
  assert.equal((await send(url + '&nested=1')).json().total, 3);
  await send('collections/' + leaf.id, undefined, 'DELETE');
  assert.deepEqual(works.get(b, current).collections, [child.id]);
  current.cited.set(c, [{ id: 'a', name: 'Paper', keys: ['k'] }]);
  const removed = (await send('collections/' + top.id + '?works=1', undefined, 'DELETE')).json();
  assert.deepEqual(removed.updated.sort(), [a, b].sort());
  assert.equal(removed.failed[0].id, c);
  assert.deepEqual((await send('collections')).json().collections, []);
  assert.equal((await send('works?place=trash')).json().total, 2);
  assert.deepEqual((await works.list({ place: 'unfiled' }, current)).works.map(w => w.id), [c]);
  assert.deepEqual((await send('trash', { workIds: [c, a] }, 'DELETE')).json().updated, [a]);
  assert.equal(works.resolve(a), undefined);
  assert.equal((await send('trash', { workId: 'typo' }, 'DELETE')).statusCode, 400);
  assert.deepEqual((await send('trash', undefined, 'DELETE')).json().updated, [b]);
  assert.equal(works.resolve(c), c);
});

test('list and tag filters agree for all fields, multiple tags, paper, collection, recent and trash', async t => {
  const { works, current, send } = routes(t);
  const [a, b, c] = works.ingest([entry({ ...common, author: 'Ann Adams', abstract: 'marker' }), baker, entry({ doi })]);
  works.addTags({ workIds: [a,b], tags: ['One', 'Two'] });
  works.addTags({ workIds: [c], tags: ['Two'] });
  works.collect(a, 'a', true, current);
  assert.equal((await send('works?place=unfiled')).json().total, 3);
  const group = works.collections.create({ name: 'A', workIds: [a, b] });
  const query = '?tag=One&tag=Two&collectionId=' + group.id + '&hasPdf=0&projectId=a&relation=collected';
  assert.equal((await send('works' + query)).json().total, 1);
  assert.deepEqual((await send('tags' + query)).json().tags, [{ name: 'One', works: 1 }, { name: 'Two', works: 1 }]);
  assert.equal((await send('works?q=marker&in=title')).json().total, 0);
  assert.equal((await send('works?q=marker&in=fields')).json().total, 1);
  assert.equal((await send('works?q=2020&in=title')).json().total, 2);
  assert.equal((await send('works?q=Adams&in=title')).json().total, 1);
  for (const invalid of ['sort=x', 'q=x&q=y', 'place=other', 'nested=sometimes', 'in=x']) {
    assert.equal((await send('works?' + invalid)).statusCode, 400);
  }
  await send('works/' + a + '/read', {});
  await send('works/' + b + '/read', {});
  const first = (await send('works?place=recent&limit=1')).json();
  assert.equal(first.works[0].id, b);
  assert.ok(first.works[0].lastRead);
  assert.equal((await send('works?place=unfiled&cursor=' + first.nextCursor)).statusCode, 400);
  works.read(a);
  assert.equal((await send('works?place=recent&cursor=' + first.nextCursor)).json().works[0].id, a);
  current.unavailable.push({ id: 'b', name: 'Uncertain' });
  assert.match((await send('works/trash', { workIds: [a] })).json().failed[0].error, /Uncertain/);
  assert.deepEqual((await send('works/trash?force=1', { workIds: [a] })).json().updated, [a]);
  assert.equal((await send('tags' + query)).json().tags.length, 0);
  assert.equal((await send('tags' + query + '&place=trash')).json().tags.length, 2);
  assert.equal((await send('works?place=recent')).json().total, 1);
  assert.deepEqual((await send('works/trash', { workIds: [a], restore: true })).json().updated, [a]);
  assert.deepEqual(works.get(a, current).collections, [group.id]);
  assert.equal((await send('works?place=recent')).json().total, 2);
});

test('creator, venue, type and last read order use displayed values with missing values last', async t => {
  const { works, current } = routes(t);
  const [a, b, c] = works.ingest([entry({ title: 'One', author: 'Amy Zimmerman', journal: 'Beta' }),
    { ...entry({ title: 'Two', author: 'Adams, Zara', journal: 'Alpha' }), type: 'book' }, entry({ doi })]);
  works.read(a);
  works.read(b);
  for (const sort of ['creator', 'venue', 'lastRead'] as const) {
    const asc = sort === 'lastRead' ? [a,b,c] : [b,a,c];
    assert.deepEqual((await works.list({ sort, order: 'asc' }, current)).works.map(w => w.id), asc);
    assert.deepEqual((await works.list({ sort, order: 'desc' }, current)).works.map(w => w.id), [asc[1], asc[0], c]);
  }
  assert.equal((await works.list({ sort: 'type', order: 'desc' }, current)).works[0].id, b);
});

test('sorting by type keeps preprints together, however their entries call them', async t => {
  const { works, current } = routes(t);
  const typed = (type: string, title: string, fields = {}) => ({ ...entry({ title, ...fields }), type });
  const ids = works.ingest([
    typed('article', 'Tides', { journal: 'arXiv preprint arXiv:2101.00001' }), typed('article', 'Waves', { journal: 'Ocean Letters' }),
    typed('misc', 'Foam', { eprint: '2101.00002', archiveprefix: 'arXiv' }), typed('misc', 'A leaflet'), typed('conference', 'Currents'),
    typed('unpublished', 'Spray'), typed('inproceedings', 'Eddies'), typed('article', 'Arxivistics', { journal: 'Archives' }),
  ]);
  const kinds = (await works.list({ sort: 'type', order: 'asc' }, current)).works.map(w => 'pjpdcpcj'[ids.indexOf(w.id)]).join('');
  assert.equal(kinds, 'jjccdppp');
});

test('colored tag positions are exclusive and renaming into a tag or deleting applies atomically, including trash', async t => {
  const { works, current, send } = routes(t), [a, b] = works.ingest([adams, baker]);
  const names = Array.from({ length: 10 }, (_, i) => 'Tag' + i);
  works.addTags({ workIds: [a,b], tags: names });
  const patch = (body: object) => send('tags', body, 'PATCH');
  for (let i = 0; i < 9; i++) assert.equal((await patch({ name: names[i], color: '#708090', position: i+1 })).statusCode, 200);
  assert.equal((await patch({ name: names[9], color: '#ff0000' })).statusCode, 409);
  assert.equal((await patch({ name: names[0], rename: 'Bad', position: 2 })).statusCode, 409);
  assert.deepEqual(works.get(a, current).tags, names);
  works.trash({ workIds: [b] }, current);
  await patch({ name: names[0], rename: names[9] });
  const tags = (await send('tags')).json().tags;
  assert.equal(tags.length, 9);
  assert.deepEqual(tags.at(-1), { name: names[9], works: 1, color: '#708090', position: 1 });
  await patch({ name: names[9], color: null });
  assert.equal((await send('tags')).json().tags.at(-1).position, undefined);
  await send('tags', { name: names[9] }, 'DELETE');
  for (const id of [a, b]) assert.deepEqual(works.get(id, current).tags, names.slice(1,9));
});

test('duplicates group compatible editions and shared imported identifiers without joining records or bridging conflicting DOIs', async t => {
  const { works, current } = routes(t);
  const title = 'A comparison of step sizes for adaptive methods';
  const [a,b,c] = works.ingest([entry({ title, year: '2022', author: 'A Fox', doi }),
    entry({ title, year: '2021', author: 'Fox, Adam', eprint: arxiv }), entry({ title, year: '2020', doi: '10.1234/third', author: 'S White' })]);
  const [x,y] = works.ingest([entry({ title: 'Rare combination of matching features', author: 'J Tang' }), entry({ doi: '10.1111/shared' })]);
  const item = entry({ title: 'Rare combination of matching features', author: 'J Tang', doi: '10.1111/linked' });
  assert.equal(works.importItem('users/1', null, item, [], true), x);
  works.edit(y, { doi: '10.1111/linked' });
  for (const text of ['Introduction', 'The same title and authors but distinct publications']) {
    for (const year of ['2019', '2020']) works.ingest([entry({ title: text, author: 'L Sands', year,
      ...(text === 'Introduction' ? {} : { doi: '10.3333/' + year }) })]);
  }
  const found = (await works.list({ place: 'duplicates' }, current)).works;
  assert.deepEqual(found.map(w => w.id).sort(), [a,b,x,y].sort());
  assert.equal(found[0].duplicates, found[1].duplicates);
  assert.equal(found[2].duplicates, found[3].duplicates);
  assert.notEqual(found[0].duplicates, found[2].duplicates);
  assert.equal(works.resolve(c), c);
  works.trash({ workIds: [b] }, current);
  assert.equal((await works.list({ place: 'duplicates' }, current)).total, 2);
  assert.equal(works.resolve(a), a);
});

test('duplicate titles distinguish first authors, book editions and series parts', async t => {
  const { open, current } = fixture(t), { works } = open();
  for (const field of ['author', 'edition', 'volume', 'part']) {
    const first = { title: 'The history of mathematics by ' + field, author: 'Alice Smith', year: '2020' };
    const pair = [first, { ...first, year: '2021' }].map((fields, i) => ({
      ...entry({ ...fields, [field]: field === 'author' ? ['Alice Smith', 'Smith, Alan'][i] : String(i + 1) }), type: 'book',
    }));
    const ids = works.ingest(pair);
    assert.notEqual(ids[0], ids[1]);
    assert.equal((await works.list({ place: 'duplicates' }, current)).total, 0, field);
  }
});

test('an explicit merge checks all revisions and keeps the chosen PDF, values and both sets of author data', async t => {
  const { works, current, shelf, send } = routes(t);
  const first = entry({ title: 'Kept title', doi: '10.9999/z', journal: 'Kept journal' }, 'first');
  const second = entry({ title: 'Other title', doi: '10.1111/a', journal: 'Other journal', volume: '2' }, 'second');
  const [a,b] = works.ingest([first, second]);
  const folders = [a,b].map(id => works.collections.create({ name: 'One', workIds: [id] }).id);
  works.collect(b, 'b', true, current);
  works.importItem('users/7', null, second, ['imported'], true);
  works.edit(a, { tags: ['mine'] });
  works.edit(b, { year: 2022, title: 'Another title', fields: { pages: '1--10' } });
  const hashes = [];
  for (const input of [first,second]) {
    const doc = await PDFDocument.create();
    doc.addPage().drawText(input.key);
    const { hash } = await shelf.add(await doc.save(), [input], input.id);
    hashes.push(hash);
    await shelf.notes.add(works.match(input)!, randomUUID(), {
      pdfHash: hash!, kind: 'region', page: 0, rect: [.1,.2,.3,.4], comment: input.key, quote: '',
    });
  }
  const previous = works.get(b, current).updatedAt;
  works.read(b);
  works.addTags({ workIds: [b], tags: ['another'] });
  const merge = (stamp: number) => send('works/merge', { keep: a, workIds: [a,b], updatedAt: { [a]: works.get(a, current).updatedAt, [b]: stamp } });
  assert.equal((await merge(previous)).statusCode, 409);
  assert.equal(works.resolve(b), b);
  works.trash({ workIds: [b] }, current);
  assert.equal((await send('works/merge', { keep: a, workIds: [b] })).statusCode, 409);
  works.trash({ workIds: [b], restore: true }, current);
  const response = await merge(works.get(b, current).updatedAt);
  assert.equal(response.statusCode, 200, response.body);
  const merged = response.json();
  assert.equal(merged.id, a);
  assert.equal(merged.title, first.fields.title);
  assert.equal(merged.venue, first.fields.journal);
  assert.equal(merged.year, 2022);
  assert.equal(merged.fields.volume, '2');
  assert.equal(merged.fields.pages, '1--10');
  assert.deepEqual(merged.tags, ['mine', 'imported', 'another']);
  assert.deepEqual(merged.collections.sort(), folders.sort());
  assert.equal(merged.collectedFor[0].id, 'b');
  assert.equal(merged.zotero.length, 1);
  assert.ok(merged.lastRead);
  assert.equal(merged.notes, 2);
  assert.equal(merged.pdf.hash, hashes[0]);
  assert.deepEqual((await shelf.notes.list(a)).notes.map(n => n.pdfHash).sort(), hashes.sort());
  assert.equal(works.resolve(b), a);
  assert.equal(works.match(second), a);
  assert.equal((await send('works/merge', { keep: a, workIds: [b] })).statusCode, 409);
});

test('a bibliography citing a retired identifier restores the merged work even after explicit identifier edits', t => {
  const { open, current } = fixture(t), { works } = open();
  for (const [field, value, retired] of [['doi', doi, '10.1234/other'], ['arxiv', arxiv, '2301.54321']]) {
    const [keep] = works.ingest([entry({ title: 'Edited ' + field })]);
    works.edit(keep, { [field]: value });
    const citation = entry({ [field === 'doi' ? 'doi' : 'eprint']: retired });
    const [id] = works.ingest([citation]);
    works.merge({ keep, workIds: [id] });
    works.trash({ workIds: [keep] }, current);
    assert.equal(works.match(citation), keep);
    assert.deepEqual(works.ingest([citation, citation]), [keep, keep]);
    assert.equal(works.get(keep, current).trashedAt, null);
    assert.equal(works.get(keep, current)[field as 'doi' | 'arxiv'], value);
  }
});

test('a bibliography rescan preserves the chosen Zotero record and corrections filled from the retired work', t => {
  const { open, current } = fixture(t), { works } = open();
  const keep = works.importItem('users/7', null, entry({ doi, title: 'Chosen version' }), [], true)!;
  const citation = entry({ doi: '10.1234/other', title: 'Paper version', year: '1999', pages: '1-3' });
  const [id] = works.ingest([citation]);
  works.edit(id, { year: 2001, fields: { pages: '4-6' } });
  works.merge({ keep, workIds: [id] });
  const chosen = works.get(keep, current);
  assert.equal(chosen.year, 2001);
  assert.deepEqual(works.ingest([citation]), [keep]);
  assert.deepEqual(works.get(keep, current).fields, chosen.fields);
  works.unlinkItem('users/7', 'k', current);
  works.importItem('users/7', null, entry({ doi, title: 'Source revision' }), [], true);
  assert.deepEqual(works.get(keep, current).fields, chosen.fields);
  const checked: LibraryInput = { ...citation, check: { status: 'verified', via: 'doi', checked: 200, differences: [], unavailable: [],
    record: { source: 'crossref', title: 'Retired record', authors: [], year: 1999, venue: 'Journal', doi: citation.fields.doi, url: 'https://example.org' } } };
  works.ingest([checked]);
  assert.equal(works.get(keep, current).title, chosen.title);
  assert.equal(works.get(keep, current).doi, chosen.doi);
  assert.equal(works.get(keep, current).year, chosen.year);
});

test('the combined title, year and byline still identify the survivor when cited or added again', t => {
  const { open, current } = fixture(t), { works } = open();
  for (const [title, extra] of [['Heat', { year: '2021', author: 'S Smith' }], ['Sun', { pages: '20' }]] as const) {
    const [keep, other] = works.ingest([entry({ title }), entry({ title: 'Other ' + title, ...extra })]);
    works.merge({ keep, workIds: [other] });
    const citation = entry(works.get(keep, current).fields);
    assert.equal(works.match(citation), keep);
    works.trash({ workIds: [keep] }, current);
    assert.deepEqual(works.ingest([citation]), [keep]);
    assert.equal(works.live(keep), keep);
  }
});

test('an identity bridge carries both sets of folders and keeps the author’s filing', t => {
  const { open, current } = fixture(t), { works } = open();
  const [a,b] = works.ingest([entry({ doi }), entry({ eprint: arxiv })]);
  const folders = [a,b].map(id => works.collections.create({ name: 'Folder', workIds: [id] }).id);
  const [survivor] = works.ingest([entry({ doi, eprint: arxiv })]);
  assert.deepEqual(works.get(survivor, current).collections.sort(), folders.sort());
});

test('BibTeX export preserves selection order, unique keys, edited TeX and nested collection scope', async t => {
  const { works, send } = routes(t);
  const [a,b] = works.ingest(['First','Second'].map(name => entry({ title: 'A {' + name + '} work', author: 'C Fox', year: '2020', file: 'private' })));
  works.edit(a, { fields: { volume: '10' } });
  const parent = works.collections.create({ name: 'one', workIds: [a] });
  works.collections.create({ name: 'two', parentId: parent.id, workIds: [b] });
  const response = await send('export', { workIds: [b, a] });
  assert.match(response.headers['content-type']!, /^text\/plain/);
  assert.match(response.body, /@article\{fox2020a,[\s\S]+\{Second\}[\s\S]+@article\{fox2020aa,[\s\S]+\{First\}[\s\S]+volume = \{10\}/);
  assert.doesNotMatch(response.body, /private/);
  assert.doesNotMatch((await send('export', { collectionId: parent.id })).body, /Second/);
  assert.equal((await send('export', { collectionId: parent.id, nested: true })).body, response.body);
});

function paper(dir: string, bib: string) {
  const root = path.join(dir, 'paper');
  fs.mkdirSync(root);
  execFileSync('git', ['init', '-q'], { cwd: root });
  fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\\begin{document}\\bibliography{refs}\\end{document}\n');
  fs.writeFileSync(path.join(root, 'refs.bib'), bib);
  return { id: 'a', name: 'Paper A', path: root, createdAt: 0 };
}

test('the shared library indexes manuscript mentions by document, section and source line', async t => {
  const { open, dir } = fixture(t), { works } = open(), index = new LibraryIndex();
  const entry = '@book{birds,title={Coastal bird census},author={May Reed},year=2024,doi={10.1000/coast}}';
  const a = paper(dir, entry + '\n@book{extra,title={A separate book}}');
  const b = { id: 'b', name: 'Atlas', path: path.join(dir, 'atlas'), createdAt: 1 };
  fs.mkdirSync(b.path);
  execFileSync('git', ['init', '-q'], { cwd: b.path });
  fs.writeFileSync(path.join(b.path, 'main.typ'), '= Atlas\nSurvey methods @atlas.\n#bibliography("refs.bib")');
  fs.writeFileSync(path.join(b.path, 'refs.bib'), entry.replace('birds', 'atlas'));
  fs.writeFileSync(path.join(a.path, 'main.tex'), '\\documentclass{article}\n\\begin{document}\n\\input{counts}\n\\nocite{extra}\n\\bibliography{refs}\n\\end{document}\n');
  fs.writeFileSync(path.join(a.path, 'counts.tex'), '\\section{Counts}\nWinter \\cite{birds} and summer\n\\cite{birds} agree.\n');
  const current = () => index.current([a, b], works, { lookup: () => ({ checks: {}, pending: 0 }) });
  try {
    const first = await current();
    const records = [...first.cited.values()];
    assert.deepEqual(first.unavailable, []);
    assert.deepEqual(records.find(items => items.length === 2), [
      { id: a.id, name: a.name, keys: ['birds'], locations: [2, 3].map(line => ({ file: 'counts.tex', line, section: '1 Counts' })) },
      { id: b.id, name: b.name, keys: ['atlas'], locations: [{ file: 'main.typ', line: 2, section: 'Atlas' }] },
    ]);
    assert.equal(records.find(items => items[0].keys.includes('extra'))![0].locations, undefined);
    fs.writeFileSync(path.join(a.path, 'counts.tex'), '\\section{Counts}\nNo mentions.\n');
    assert.equal([...(await current()).cited.values()].find(items => items.length === 2)![0].locations, undefined);
  } finally { await index.stop(); }
});

test('ambiguous citation keys never put the same mention on unrelated works', async t => {
  const { open, dir } = fixture(t), { works } = open(), index = new LibraryIndex();
  const first = '@book{same,title={Coastal bird census},doi={10.1000/coast}}';
  const a = paper(dir, first);
  const other = path.join(a.path, 'more.bib');
  fs.writeFileSync(other, '@book{same,title={Urban transport},doi={10.1000/transport}}');
  fs.writeFileSync(path.join(a.path, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nBirds \\cite{same}.\n\\bibliography{refs,more}\n\\end{document}');
  const citing = async () => [...(await index.current([a], works, { lookup: () => ({ checks: {}, pending: 0 }) })).cited.values()].flat();
  try {
    assert.deepEqual((await citing()).map(record => record.locations), [undefined, undefined]);
    fs.writeFileSync(other, first);
    assert.deepEqual((await citing()).map(record => record.locations), [[{ file: 'main.tex', line: 3, section: null }]]);
  } finally { await index.stop(); }
});

// Stopping Manuscripts also stops the engine's Git runner for this process.
const manuscripts = new Manuscripts();
after(() => manuscripts.stop());

test('library pages follow the compiled manuscript and disappear on a source change', async t => {
  if (spawnSync('pdflatex', ['--version']).status !== 0 || spawnSync('latexmk', ['-v']).status !== 0) return t.skip('requires pdflatex and latexmk');
  const { open, dir } = fixture(t), { works } = open();
  const a = paper(dir, '@book{birds,title={Coastal bird census},author={May Reed},year=2024,publisher={Field}}');
  const main = '\\documentclass{article}\n\\usepackage{layouttest}\n\\begin{document}\nIntroduction.\\nextpart\n\\section{Counts}\nSurvey results \\cite{birds}.\n\\iffalse\\cite{birds}\\fi\n\\bibliographystyle{plain}\n\\bibliography{refs}\n\\end{document}\n';
  const style = path.join(a.path, 'layouttest.sty');
  fs.writeFileSync(style, '\\newcommand{\\nextpart}{\\newpage}\n');
  fs.writeFileSync(path.join(a.path, 'main.tex'), main);
  execFileSync('git', ['add', '.'], { cwd: a.path, stdio: 'pipe' });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Paper'], { cwd: a.path });
  const index = new LibraryIndex(project => manuscripts.citationBuild(project.id, project.path));
  const locations = async () => [...(await index.current([a], works, { lookup: () => ({ checks: {}, pending: 0 }) })).cited.values()][0][0].locations;
  const place = { file: 'main.tex', line: 6, section: '1 Counts' };
  const hidden = { ...place, line: 7 };
  try {
    assert.deepEqual(await locations(), [place, hidden]);
    const build = await manuscripts.runBuild(a.id, a.path, { wait: true });
    assert.equal(build?.status, 'ready', build?.error ?? undefined);
    assert.equal(build?.pages, 2);
    assert.deepEqual(await locations(), [{ ...place, page: 2 }, hidden]);
    fs.writeFileSync(style, '\\newcommand{\\nextpart}{}\n');
    assert.deepEqual(await locations(), [place, hidden]);
  } finally { await index.stop(); }
});

test('same-title authors keep separate PDFs and acquire their own DOIs in either order', async t => {
  for (const [one, two] of [[adams, baker], [baker, adams]]) {
    const { open, current } = fixture(t), shelf = open(), { works } = shelf;
    const [a] = works.ingest([one], { kind: 'bibliography', projectId: 'a' });
    const pdf = await shelf.add(Buffer.from('%PDF-1.4\nA'), [one], one.id);
    await shelf.idle();
    assert.equal(shelf.pdfOf(two), null);
    const [b] = works.ingest([two], { kind: 'bibliography', projectId: 'b' });
    assert.notEqual(b, a);
    assert.equal(works.get(b, current).pdf, null);
    const other = await shelf.add(Buffer.from('%PDF-1.4\nB'), [two], two.id);
    await shelf.idle();
    assert.deepEqual(works.ingest([entry({ ...two.fields, doi }), entry({ ...one.fields, doi: doi + '2' })]), [b, a]);
    assert.deepEqual(works.ingest([one, two]), [a, b]);
    assert.equal(works.pdf(a)?.hash, pdf.hash);
    assert.equal(works.pdf(b)?.hash, other.hash);
    assert.equal(shelf.pdfOf(one)?.hash, pdf.hash);
    assert.equal(shelf.pdfOf(two)?.hash, other.hash);
    assert.equal((await works.list({ hasPdf: true }, current)).total, 2);
  }
});

test('two different books do not share one work or give a later DOI to the wrong author', t => {
  const { open, current } = fixture(t), { works } = open();
  const [a, b] = works.ingest([adams, baker]);
  works.ingest([entry({ ...baker.fields, doi })]);
  assert.equal(works.get(a, current).doi, null);
  assert.equal(works.get(b, current).doi, doi);
});

test('deleting a namesake cannot transfer its title link to another work on the next scan', async t => {
  const { open, current } = fixture(t), shelf = open();
  const [a, b] = shelf.works.ingest([adams, baker]);
  await shelf.add(Buffer.from('%PDF-1.4\nA'), [adams], adams.id);
  await shelf.idle();
  shelf.works.delete(a, current);
  assert.deepEqual(shelf.works.ingest([baker]), [b]);
  assert.equal(shelf.pdfOf(baker), null);
});

test('a preprint and publication match by shared family despite spelling, order and truncation', t => {
  const { open } = fixture(t), { works } = open();
  const preprint = entry({ ...common, author: 'van der Meer, Sue and John Doe', eprint: arxiv });
  const published = entry({ ...common, author: 'S. Meer and others', doi });
  const [a, b] = works.ingest([preprint, published]);
  assert.equal(b, a);
  assert.equal(works.match(entry({ ...common, author: 'Doe, J. and S. Meer' })), a);
  assert.equal(works.match(entry(common)), a);
});

test('a paper known as a preprint and as published shows where and when it was published, in either order', t => {
  const published = { ...entry({ ...adams.fields, booktitle: 'Coastal Science', pages: '1--5', year: '2022' }), type: 'inproceedings' };
  for (const early of [
    { ...entry({ ...adams.fields, year: '2022', eprint: arxiv, archiveprefix: 'arXiv' }), type: 'misc' },
    { ...entry({ ...adams.fields, year: '2022', journal: 'arXiv preprint arXiv:' + arxiv }), type: 'article' },
  ]) for (const inputs of [[early, published], [published, early]]) {
    const { current, open } = fixture(t), { works } = open();
    const [a, b] = works.ingest(inputs), work = works.get(a, current);
    assert.equal(b, a);
    assert.equal(work.type, 'inproceedings');
    assert.equal(work.venue, 'Coastal Science');
    assert.equal(work.year, 2022);
    assert.equal(work.fields.pages, '1--5');
    assert.equal(work.arxiv, arxiv);
  }
});

test('cross-year PDF matches require one publication and a preprint with the full same byline', t => {
  const { open } = fixture(t), { works } = open();
  const author = 'Adams, Ann and Baker, Ben';
  const article = entry({ ...common, year: '2025', author, journal: 'Math Today', doi });
  const draft = { ...entry({ ...common, year: '2023', eprint: arxiv, author }), type: 'misc' };
  const [id] = works.ingest([article]);
  assert.equal(works.match(draft), undefined);
  assert.equal(works.match(draft, 'pdf'), id);
  const conflicts: Record<string, string>[] = [{ author: 'Ann Adams' }, { author: 'Ann Adams and Bea Baker' }, { doi: '10.1234/other' }, { year: '2026' }];
  for (const change of conflicts) {
    assert.equal(works.match({ ...draft, fields: { ...draft.fields, ...change } }, 'pdf'), undefined);
  }
  const later = entry({ ...article.fields, year: '2026', doi: '10.1234/new' });
  const [edition] = works.ingest([later], { kind: 'pdf' });
  assert.notEqual(edition, id);
  assert.equal(works.match(draft, 'pdf'), undefined);
});

test('a PDF preprint cannot overwrite a Zotero publication or supply its revision year', t => {
  const draft = { ...entry({ ...adams.fields, year: '2023', eprint: arxiv, abstract: 'Draft.' }), type: 'misc' };
  const article = entry({ title: common.title, author: 'Ann Adams', journal: 'Math Today', date: '2025-04-01', abstract: 'Published.' });
  for (const order of ['zotero', 'article', 'draft']) {
    const { open, current } = fixture(t), { works } = open();
    const id = order === 'zotero' ? works.importItem('users/7', null, article, [], true)!
      : works.ingest([order === 'draft' ? draft : article])[0];
    assert.equal(works.ingest([order === 'draft' ? article : draft], { kind: 'pdf' })[0], id);
    const work = works.get(id, current);
    assert.equal(work.year, 2025, order);
    assert.equal(work.type, 'article');
    assert.equal(work.arxiv, arxiv);
    if (order !== 'draft') assert.equal(work.fields.abstract, 'Published.');
  }
});

test('a PDF preprint cannot match an incomplete saved byline or a thesis by title across years', t => {
  const draft = { ...entry({ ...adams.fields, year: '2023', eprint: arxiv }), type: 'misc' };
  const article = entry({ ...adams.fields, year: '2025', journal: 'Math Today' });
  const thesis = { ...entry({ ...adams.fields, year: '2025', school: 'Math College' }), type: 'phdthesis' };
  for (const [before, after] of [[article, draft], [draft, article], [thesis, draft], [draft, thesis]]) {
    const { open } = fixture(t), { works } = open();
    const saved = before === thesis || after === thesis ? before : { ...before, fields: { ...before.fields, author: 'Adams, Ann and others' } };
    const [id] = works.ingest([saved]);
    assert.notEqual(works.ingest([after], { kind: 'pdf' })[0], id);
  }
});

test('ambiguous title-only entries get a stable separate record, without guessing or absorbing the known authors', t => {
  const { open } = fixture(t), { works } = open();
  const a = entry({ ...adams.fields, doi }), b = entry({ ...baker.fields, doi: doi + '2' });
  const ids = works.ingest([a, b]);
  const unknown = entry(common);
  assert.equal(works.match(unknown), undefined);
  const [id] = works.ingest([unknown]);
  assert.ok(!ids.includes(id));
  works.edit(id, { tags: ['unidentified'] });
  assert.deepEqual(open().works.ingest([unknown, adams, baker, a, b]), [id, ...ids, ...ids]);
});

test('a new namesake makes an earlier cached authorless reference ambiguous', async t => {
  const { open, dir } = fixture(t), { works } = open(), index = new LibraryIndex();
  const make = (id: string, author: string) => {
    const root = path.join(dir, id);
    fs.mkdirSync(root);
    return { ...paper(root, '@book{' + id + ',title={' + common.title + '},year=2020,author={' + author + '}}'), id };
  };
  const a = make('a', 'Ann Adams'), b = make('b', 'Bob Baker'), unknown = make('unknown', '');
  const checker = { lookup: () => ({ checks: {}, pending: 0 }) };
  try {
    const before = await index.current([a, unknown], works, checker);
    assert.equal(before.cited.size, 1);
    const after = await index.current([a, unknown, b], works, checker);
    assert.equal(after.cited.size, 3);
    for (const [id, papers] of after.cited) {
      assert.equal(papers.length, 1);
      if (papers[0].id === 'unknown') assert.deepEqual(works.get(id, after).authors, []);
    }
    assert.deepEqual((await index.current([a, unknown, b], works, checker)).cited, after.cited);
  } finally { await index.stop(); }
});

async function annotateUnknown(shelf: Library, unknown: LibraryInput, id: string) {
  shelf.works.edit(id, { tags: ['mine'] });
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const { hash } = await shelf.add(await pdf.save(), [unknown], unknown.id);
  await shelf.idle();
  await shelf.notes.add(id, randomUUID(), { kind: 'sticky', page: 0, rect: [0.1, 0.2, 0.3, 0.4], comment: 'Keep this', quote: '', pdfHash: hash! });
  return hash;
}

test('deleting a namesake immediately reunites a cached ambiguous citation and its author data', async t => {
  const { dir, open } = fixture(t), shelf = open(), { works } = shelf, index = new LibraryIndex();
  const [survivor, other] = works.ingest([entry({ ...adams.fields, doi }), entry({ ...baker.fields, doi: doi + '2' })]);
  const original = paper(dir, '@article{u,title={' + common.title + '}, year=2020}');
  const scan = () => index.current([original], works, { lookup: () => ({ checks: {}, pending: 0 }) });
  try {
    const before = await scan(), unknown = entry(common, 'u'), id = works.match(unknown)!;
    assert.ok(![survivor, other].includes(id));
    assert.deepEqual(before.cited.get(id)?.[0].keys, ['u']);
    const hash = await annotateUnknown(shelf, unknown, id);
    works.delete(other, before);
    assert.equal(works.match(unknown), survivor);
    const after = await scan();
    assert.deepEqual([...after.cited.keys()], [survivor]);
    assert.equal(works.resolve(id), survivor);
    const { works: listed } = await works.list({}, after);
    assert.deepEqual(listed.map(w => [w.id, w.citedBy[0].keys, w.tags, w.pdf?.hash]), [[survivor, ['u'], ['mine'], hash]]);
    assert.deepEqual((await shelf.notes.list(survivor)).notes.map(n => [n.workId, n.comment]), [[survivor, 'Keep this']]);
    assert.deepEqual((await scan()).cited, after.cited);
  } finally { await index.stop(); }
});

test('a late DOI and arXiv bridge reunites an ambiguous citation and its author data on the first scan', async t => {
  const { dir, open } = fixture(t), shelf = open(), { works } = shelf, index = new LibraryIndex();
  const fields = 'title={' + common.title + '}, year=2020';
  const original = paper(dir, '@article{d,' + fields + ',author={Ann Adams},doi={' + doi + '}}\n'
    + '@article{p,' + fields + ',eprint={' + arxiv + '}}\n@article{u,' + fields + '}');
  const other = fs.mkdtempSync(path.join(dir, 'other-'));
  const bridge = { ...paper(other, '@article{bridge,doi={' + doi + '},eprint={' + arxiv + '}}'), id: 'b' };
  const checker = { lookup: () => ({ checks: {}, pending: 0 }) };
  try {
    const before = await index.current([original], works, checker);
    assert.equal(before.cited.size, 3);
    const unknown = entry(common, 'u'), id = works.match(unknown)!;
    assert.deepEqual(before.cited.get(id)?.[0].keys, ['u']);
    const hash = await annotateUnknown(shelf, unknown, id);
    const scan = () => index.current([original, bridge], works, checker);
    const merged = await scan(), survivor = works.match(entry({ doi }))!;
    assert.equal(merged.cited.size, 1);
    assert.deepEqual(merged.cited.get(survivor)?.map(p => p.keys), [['d', 'p', 'u'], ['bridge']]);
    assert.equal(works.resolve(id), survivor);
    assert.deepEqual(works.get(survivor, merged).tags, ['mine']);
    assert.equal(works.pdf(survivor)?.hash, hash);
    assert.deepEqual((await shelf.notes.list(survivor)).notes.map(n => [n.workId, n.comment]), [[survivor, 'Keep this']]);
    assert.deepEqual((await scan()).cited, merged.cited);
    fs.appendFileSync(path.join(original.path, 'refs.bib'), '\n% unrelated edit\n');
    assert.deepEqual((await scan()).cited, merged.cited);
  } finally { await index.stop(); }
});

test('the paper report and evidence agree when namesakes fall in different ingestion batches', async t => {
  const { dir, open } = fixture(t), shelf = open();
  const lines = Array.from({ length: 100 }, (_, i) => '@article{k' + i + ', doi={10.1234/filler' + i + '}}\n').join('');
  const project = paper(dir, '@book{adams,title={' + common.title + '},year=2020,author={Ann Adams}}\n'
    + '@book{unknown,title={' + common.title + '},year=2020}\n' + lines
    + '@book{baker,title={' + common.title + '},year=2020,author={Bob Baker}}');
  const report = await libraryReport(project.path, { online: false, zotero: false, checker: { lookup: () => ({ checks: {}, pending: 0 }) } }, shelf);
  const ids = ['adams', 'unknown', 'baker'].map(key => report.library.entries['refs.bib#' + key].workId);
  assert.equal(new Set(ids).size, 3);
  assert.equal(shelf.works.match({ ...entry(common), type: 'book' }), ids[1]);
});

test('cleared and corrected identifiers cannot return through exported URLs or arXiv notes', t => {
  const { open, current } = fixture(t), { works } = open();
  const original = entry({ ...common, doi, url: 'https://doi.org/' + doi, note: 'arXiv:' + arxiv });
  const [id] = works.ingest([original]);
  works.edit(id, { doi: null, arxiv: null });
  const cleared = works.get(id, current);
  assert.equal(works.match(entry(cleared.fields)), id);
  assert.equal(cleared.url, null);
  assert.deepEqual(cleared.fields, common);
  works.edit(id, { doi: '10.1234/right', arxiv: '2402.99999', url: 'https://arxiv.org/abs/' + arxiv });
  const changed = works.get(id, current);
  assert.equal(changed.url, null);
  assert.ok(!JSON.stringify(changed.fields).includes(arxiv));
  assert.equal(works.match(entry(changed.fields)), id);
});

test('a short work exported without paper-local fields keeps its fallback identity', t => {
  const { open } = fixture(t), { works } = open();
  const local = entry({ title: 'X', file: 'C:/docs/local.pdf', pdf: 'relative.pdf', groups: 'draft', 'bdsk-file-1': 'blob' });
  const plain = entry({ title: 'X' });
  const [id] = works.ingest([local]);
  const reopened = open().works;
  assert.equal(reopened.match(plain), id);
  assert.deepEqual(reopened.ingest([plain, local, entry({ title: 'X', file: 'other.pdf' })]), [id, id, id]);
});

test('list and detail never expose attachment paths but preserve source fields on disk', async t => {
  const { open, current, file } = fixture(t), { works } = open();
  const local = { file: 'C:/local/a.pdf', files: 'other.pdf', pdf: '/home/user/a.pdf', 'local-path': 'C:/local',
    'bdsk-file-1': 'raw', url: 'file:///home/user/a.pdf', attachment: 'relative.pdf', extra: 'C:\\private\\paper' };
  const [id] = works.ingest([entry({ ...common, ...local })]);
  for (const work of [works.get(id, current), (await works.list({}, current)).works[0]]) {
    assert.deepEqual(work.fields, common);
    assert.equal(work.url, null);
  }
  const db = new DatabaseSync(file);
  assert.deepEqual(JSON.parse(String(db.prepare('SELECT data FROM works WHERE id=?').get(id)?.data)).fields, { ...common, ...local });
  db.close();
});

test('search includes only current citation keys in scope, with filters and stable paging', async t => {
  const { open, current } = fixture(t), shelf = open(), { works } = shelf;
  const [a, b] = works.ingest([entry({ title: 'Alpha', doi }), entry({ title: 'Beta', doi: doi + '2' })]);
  works.addTags({ workIds: [a], tags: ['Read'] });
  current.cited.set(a, [{ id: 'a', name: 'A', keys: ['a-key', 'local:Smith11'] }, { id: 'b', name: 'B', keys: ['different'] }]);
  current.cited.set(b, [{ id: 'b', name: 'B', keys: ['local:Smith12'] }]);
  const app = fastify();
  registerLibraryWorkRoutes(app, () => shelf, async () => current);
  t.after(() => app.close());
  const search = async (suffix = '') => (await app.inject({ method: 'GET',
    url: '/api/library/works?q=local%3AsMith&sort=title&limit=1' + suffix })).json();
  const first = await search();
  assert.equal(first.total, 2);
  assert.equal(first.works[0].id, a);
  const last = await search('&cursor=' + first.nextCursor);
  assert.equal(last.total, 2);
  assert.equal(last.works[0].id, b);
  assert.equal((await search('&projectId=b&relation=cited')).total, 1);
  assert.equal((await search('&projectId=b&tag=Read')).total, 0);
  assert.equal((await search('&projectId=a&tag=Read&hasPdf=false')).total, 1);
  current.cited.get(a)![0].keys = ['new-key'];
  assert.equal((await search('&projectId=a')).total, 0);
  assert.equal((await search()).total, 1);
});

test('work routes require a current revision, reject stale writes and cannot mutate a retired id', async t => {
  const { open, current } = fixture(t), shelf = open(() => 1000), { works } = shelf;
  const [id, other] = works.ingest([entry({ doi }), entry({ eprint: arxiv })]);
  const app = fastify();
  registerLibraryWorkRoutes(app, () => shelf, async () => current);
  t.after(() => app.close());
  const base = '/api/library/works/';
  const send = (method: 'PATCH' | 'DELETE', id: string, query: string) => app.inject({
    method, url: base + id + query, payload: method === 'PATCH' ? { tags: ['old'] } : undefined,
  });
  for (const method of ['PATCH', 'DELETE'] as const) {
    for (const query of ['', '?updatedAt=-1', '?updatedAt=1.2', '?updatedAt=9&updatedAt=1', '?updatedAt=9007199254740992']) {
      assert.equal((await send(method, id, query)).statusCode, 400);
    }
  }
  const stamp = '?updatedAt=1000';
  const edit = await send('PATCH', id, stamp);
  assert.equal(edit.statusCode, 200);
  assert.ok(edit.json().updatedAt > 1000);
  const [merged] = works.ingest([entry({ doi, eprint: arxiv })]);
  const alias = merged === id ? other : id, latest = works.get(merged, current);
  assert.ok(latest.updatedAt > edit.json().updatedAt);
  assert.equal((await app.inject({ method: 'GET', url: base + alias })).json().id, merged);
  for (const method of ['PATCH', 'DELETE'] as const) {
    for (const [target, query] of [[merged, stamp], [alias, '?updatedAt=' + latest.updatedAt]]) {
      const response = await send(method, target, query + '&force=1');
      assert.equal(response.statusCode, 409);
      assert.equal(response.json().code, 'WORK_CHANGED');
    }
  }
  assert.deepEqual(works.get(merged, current), latest);
});

test('same-millisecond edits have one winner', async t => {
  const { open, current } = fixture(t), shelf = open(() => 1000), { works } = shelf;
  const [id] = works.ingest([entry({ doi })]);
  const app = fastify();
  registerLibraryWorkRoutes(app, () => shelf, async () => current);
  t.after(() => app.close());
  const url = '/api/library/works/';
  const patch = (title: string) => app.inject({ method: 'PATCH', url: url + id + '?updatedAt=1000', payload: { title } });
  const edits = await Promise.all([patch('One'), patch('Two')]);
  assert.deepEqual(edits.map(r => r.statusCode).sort(), [200, 409]);
});

test('atomic tag removal preserves concurrent additions', async t => {
  const { open, current } = fixture(t), shelf = open(() => 1000), { works } = shelf;
  const [id] = works.ingest([entry({ doi })]);
  const app = fastify(), url = '/api/library/works/';
  registerLibraryWorkRoutes(app, () => shelf, async () => current);
  t.after(() => app.close());
  const tags = (body: object) => app.inject({ method: 'POST', url: url + 'tags', payload: { workIds: [id], ...body } });
  await tags({ tags: ['keep', 'remove'] });
  const before = works.get(id, current);
  assert.equal((await tags({ remove: [' remove '] })).statusCode, 200);
  assert.deepEqual(works.get(id, current).tags, ['keep']);
  assert.ok(works.get(id, current).updatedAt > before.updatedAt);
  assert.equal((await tags({ tags: ['add'], remove: ['keep'] })).statusCode, 200);
  assert.deepEqual(works.get(id, current).tags, ['add']);
  assert.equal((await tags({ tags: [], remove: [] })).statusCode, 400);
});

test('collection and PDF changes invalidate a stale work deletion', async t => {
  const { open, current } = fixture(t), shelf = open(() => 1000), { works } = shelf;
  const input = entry({ doi });
  const [id] = works.ingest([input]);
  const before = works.get(id, current);
  works.collect(id, 'a', true, current);
  const collected = works.get(id, current);
  assert.ok(collected.updatedAt > before.updatedAt);
  await shelf.add(Buffer.from('%PDF-1.4\nnew'), [input], input.id);
  await shelf.idle();
  const attached = works.get(id, current);
  assert.ok(attached.updatedAt > collected.updatedAt);
  assert.throws(() => works.delete(id, current, true, collected.updatedAt), { code: 'WORK_CHANGED' });
});

for (const change of ['same stamp', 'during scan', 'continuously']) {
  test('deletion rechecks bibliography bytes when the paper changes ' + change, async t => {
    const { dir, open } = fixture(t), shelf = open(), index = new LibraryIndex(), app = fastify();
    const lines = Array.from({ length: 101 }, (_, i) => '@article{k' + i + ', doi={10.1234/filler' + i + '}}\n').join('');
    const old = lines + '@article{last,doi={10.1234/xyz}}\n';
    const project = paper(dir, old), file = path.join(project.path, 'refs.bib');
    const timestamp = new Date('2020-01-01T00:00:00Z');
    fs.utimesSync(file, timestamp, timestamp);
    const [id] = shelf.works.ingest([entry({ doi })]);
    shelf.works.addTags({ workIds: [id], tags: ['mine'] });
    let changes = 0, deleting = false;
    const checker = { lookup(batch: { id: string }[]) {
      if (deleting && batch.length === 100 && (change === 'continuously' || (change === 'during scan' && !changes))) {
        changes++;
        setImmediate(() => fs.writeFileSync(file, change === 'continuously' ? old + '% ' + changes : old.replace('xyz', 'abc')));
      }
      return { checks: {}, pending: 0 };
    } };
    registerLibraryWorkRoutes(app, () => shelf, (verify = false) => index.current([project], shelf.works, checker, verify));
    try {
      const url = '/api/library/works/' + id;
      const work = (await app.inject({ method: 'GET', url })).json();
      assert.deepEqual(work.citedBy, []);
      if (change === 'same stamp') {
        fs.writeFileSync(file, old.replace('xyz', 'abc'));
        fs.utimesSync(file, timestamp, timestamp);
      }
      deleting = true;
      const response = await app.inject({ method: 'DELETE', url: url + '?force=1&updatedAt=' + work.updatedAt });
      deleting = false;
      assert.equal(response.statusCode, 409, response.body);
      assert.equal(response.json().code, change === 'continuously' ? 'WORK_REFERENCES_CHANGED' : 'WORK_CITED');
      assert.deepEqual(shelf.works.get(id, { cited: new Map(), papers: new Map(), unavailable: [] }).tags, ['mine']);
      if (change === 'continuously') assert.ok(changes > 1);
    } finally { await app.close(); await index.stop(); }
  });
}

test('replacing an external PDF with the same size and mtime invalidates the old hash and moves its links', async t => {
  const { dir, open, current, file } = fixture(t), shelf = open();
  const [id] = shelf.works.ingest([entry({ doi, eprint: arxiv })]);
  const before = '%PDF-1.4\nold', after = '%PDF-1.4\nnew', external = path.join(dir, 'outside.pdf');
  fs.writeFileSync(external, before);
  const mtime = new Date(1600000000000);
  fs.utimesSync(external, mtime, mtime);
  const stat = fs.statSync(external);
  const db = new DatabaseSync(file);
  db.prepare('INSERT INTO pdfs VALUES(?,?)').run(digest(before), JSON.stringify({ file: external, source: 'zotero', pages: 2, text: 'ready', added: 1 }));
  db.prepare('INSERT INTO files(path,size,mtime,hash) VALUES(?,?,?,?)').run(external, stat.size, stat.mtimeMs, digest(before));
  for (const identity of ['doi:' + doi, 'arxiv:' + arxiv]) db.prepare('INSERT INTO links VALUES(?,?)').run(identity, digest(before));
  const anchor = { kind: 'sticky', page: 1, rect: [0.1, 0.2, 0.3, 0.4], comment: 'Keep this', quote: '', pdfHash: digest(before) };
  db.prepare("INSERT INTO work_notes VALUES('note', ?, ?, 'request', 1, 1, NULL)").run(id, JSON.stringify(anchor));
  db.close();
  const app = fastify();
  registerLibraryWorkRoutes(app, () => shelf, async () => current);
  t.after(() => app.close());
  const read = (bytes: string) => app.inject({ method: 'GET', url: '/api/library/works/' + id + '/pdfs/' + digest(bytes) });
  assert.equal((await read(before)).body, before);
  // Windows refuses to replace the file until the response above has closed it.
  await atomicWriteAsync(external, after);
  fs.utimesSync(external, mtime, mtime);
  assert.equal(fs.statSync(external).mtimeMs, stat.mtimeMs);
  assert.equal((await read(before)).statusCode, 404);
  assert.equal(shelf.file(digest(before)), null);
  assert.equal((await read(after)).body, after);
  assert.equal(shelf.works.pdf(id)?.hash, digest(after));
  const [note] = (await shelf.notes.list(id)).notes;
  assert.equal(note.pdfHash, digest(before));
  assert.equal(note.placement, null, 'an old position is no longer authoritative');
  const inspect = new DatabaseSync(file);
  assert.equal(inspect.prepare('SELECT count(*) AS n FROM links WHERE hash=?').get(digest(after))?.n, 2);
  assert.equal(inspect.prepare('SELECT hash FROM files WHERE path=?').get(external)?.hash, digest(after));
  inspect.close();
  fs.appendFileSync(external, '\nannotation');
  assert.equal(shelf.file(digest(after)), null);
  assert.equal(shelf.works.pdf(id)?.hash, digest(after + '\nannotation'));
  fs.writeFileSync(external, 'truncated during save');
  assert.equal(shelf.works.pdf(id), null);
  fs.writeFileSync(external, before);
  assert.equal(shelf.works.pdf(id)?.hash, digest(before));
});

test('paper report, evidence and reader resolve the same PDF after merging two versions', async t => {
  const { open, current, dir } = fixture(t), shelf = open();
  const preprint = entry({ eprint: arxiv }, 'preprint'), article = entry({ doi }, 'article');
  shelf.works.ingest([preprint, article]);
  for (const input of [preprint, article]) await shelf.add(Buffer.from('%PDF-1.4\n' + input.key), [input], input.id);
  await shelf.idle();
  const [id] = shelf.works.ingest([entry({ doi, eprint: arxiv })]);
  const project = paper(dir, '@article{preprint,eprint={' + arxiv + '}}\n@article{article,doi={' + doi + '}}\n');
  const report = await libraryReport(project.path, { online: false, zotero: false, checker: { lookup: () => ({ checks: {}, pending: 0 }) } }, shelf);
  const hash = shelf.works.get(id, current).pdf!.hash;
  const app = fastify();
  registerLibraryWorkRoutes(app, () => shelf, async () => current);
  t.after(() => app.close());
  for (const input of [preprint, article]) {
    const found = report.library.entries[input.id];
    assert.equal(found.pdf?.hash, hash);
    assert.equal(shelf.pdfOf(input)?.hash, hash);
    assert.equal((await app.inject({ method: 'GET', url: '/api/library/works/' + found.workId + '/pdfs/' + hash })).statusCode, 200);
  }
});

test('a short title saved with a PDF can be read and replaced from its paper', async t => {
  const { open, dir } = fixture(t), shelf = open();
  const short = entry({ title: 'Deep Sets' });
  const [id] = shelf.works.ingest([short]);
  const bytes = '%PDF-1.4\nfirst', file = path.join(dir, 'upload.pdf');
  fs.writeFileSync(file, bytes);
  shelf.attachWorkPdf(id, file, digest(bytes));
  await shelf.idle();
  const project = paper(dir, '@article{k,title={Deep Sets}}\n');
  const report = async () => (await libraryReport(project.path, { online: false, zotero: false, checker: { lookup: () => ({ checks: {}, pending: 0 }) } }, shelf)).library.entries[short.id];
  assert.equal((await report()).pdf?.hash, digest(bytes));
  const replacement = await shelf.add(Buffer.from('%PDF-1.4\nreplacement'), [short], short.id);
  await shelf.idle();
  assert.equal((await report()).pdf?.hash, replacement.hash);
  assert.equal(shelf.pdfOf(short)?.hash, replacement.hash);
  assert.equal(shelf.works.pdf(id)?.hash, replacement.hash);
});

test('a paper can upload a PDF for a title-only work that has no author or year', async t => {
  const { open } = fixture(t), shelf = open(), short = entry({ title: 'Deep Sets' });
  const [id] = shelf.works.ingest([short]);
  const upload = await shelf.add(Buffer.from('%PDF-1.4\nnew'), [short], short.id);
  await shelf.idle();
  assert.equal(shelf.works.pdf(id)?.hash, upload.hash);
});

test('an old PDF library upgrades in place, reopens and keeps works independently of PDF cleanup', t => {
  const { file, open, current, dir } = fixture(t);
  const db = new DatabaseSync(file);
  const bytes = Buffer.from('%PDF-1.4\n'), hash = createHash('sha256').update(bytes).digest('hex');
  const external = path.join(dir, 'external.pdf');
  fs.writeFileSync(external, bytes);
  db.exec(`CREATE TABLE pdfs(hash TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE links(identity TEXT PRIMARY KEY, hash TEXT NOT NULL);
    CREATE TABLE rejected(identity TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(identity, hash));
    CREATE TABLE misses(identity TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE files(path TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime REAL NOT NULL, hash TEXT NOT NULL);
    CREATE TABLE settings(name TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO settings VALUES('zotero', 'on');
    INSERT INTO rejected VALUES('title:rejected', 'old');
    INSERT INTO misses VALUES('title:missing', '{}');
    INSERT INTO files VALUES('file', 1, 2, 'hash')`);
  db.prepare('INSERT INTO pdfs VALUES(?,?)').run(hash, JSON.stringify({ file: external, source: 'zotero', pages: 1, text: 'ready', added: 1 }));
  db.prepare('INSERT INTO links VALUES(?,?)').run('doi:' + doi, hash);
  db.close();
  const original = entry({ doi });
  const first = open(), [id] = first.works.ingest([original]);
  first.works.edit(id, { tags: ['read'], title: 'Title from author' });
  first.works.collect(id, 'a', true, current);
  const before = first.works.get(id, current);
  assert.equal(before.pdf?.hash, hash);
  const second = open();
  assert.deepEqual(second.works.ingest([original]), [id]);
  assert.deepEqual(second.works.get(id, current), before);
  const inspect = new DatabaseSync(file);
  for (const table of ['pdfs', 'links', 'rejected', 'misses']) assert.equal(inspect.prepare('SELECT * FROM ' + table).all().length, 1);
  assert.equal(inspect.prepare("SELECT hash FROM files WHERE path='file'").get()?.hash, 'hash');
  assert.equal(inspect.prepare("SELECT hash FROM files WHERE path=?").get(external)?.hash, hash);
  assert.equal(inspect.prepare("SELECT value FROM settings WHERE name='zotero'").get()?.value, 'on');
  assert.equal(inspect.prepare('SELECT count(*) AS n FROM settings').get()?.n, 1);
  // An older client can still replace a cache row using its four named
  // columns. The missing stamp must force a fresh hash even at the same mtime.
  const stat = fs.statSync(external);
  inspect.prepare('INSERT OR REPLACE INTO files(path,size,mtime,hash) VALUES(?,?,?,?)').run(external, stat.size, stat.mtimeMs, digest('stale'));
  assert.equal(second.works.pdf(id)?.hash, hash);
  assert.equal(inspect.prepare('SELECT hash FROM files WHERE path=?').get(external)?.hash, hash);
  let revision = before.updatedAt;
  const checkRemoved = (library: Library) => {
    const after = library.works.get(id, current);
    assert.ok(after.updatedAt > revision);
    revision = after.updatedAt;
    assert.deepEqual(after, { ...before, pdf: null, updatedAt: revision });
  };
  second.status([original], { online: false, zotero: false });
  checkRemoved(second);
  assert.ok(fs.existsSync(external));
  inspect.prepare('INSERT INTO links VALUES(?,?)').run('doi:' + doi, hash);
  second.setUseZotero(false);
  checkRemoved(second);
  assert.ok(fs.existsSync(external));
  second.setUseZotero(true);
  inspect.prepare('INSERT INTO links VALUES(?,?)').run('doi:' + doi, hash);
  inspect.close();
  fs.unlinkSync(external);
  assert.equal(second.pdfOf(original), null);
  checkRemoved(open());
});

test('a merge uses the latest correction to each field even after a later PDF attachment', async t => {
  let now = 1000;
  const { open, current } = fixture(t), shelf = open(() => now);
  const preprint = entry({ eprint: arxiv }), article = entry({ doi, pages: '1--5' });
  const [a, b] = shelf.works.ingest([preprint, article]);
  now = 2000;
  shelf.works.edit(b, { title: 'Early title', fields: { volume: '1', pages: '5--8' } });
  now = 3000;
  shelf.works.edit(a, { title: 'Final title', venue: 'Early venue', fields: { volume: '2', pages: null } });
  now = 4000;
  shelf.works.edit(b, { venue: 'Final venue', fields: { volume: '3' } });
  now = 5000;
  await shelf.add(Buffer.from('%PDF-1.4\npreprint'), [preprint], preprint.id);
  await shelf.idle();
  assert.ok(shelf.works.get(a, current).updatedAt > shelf.works.get(b, current).updatedAt);
  now = 6000;
  const { works } = open(() => now);
  const [id] = works.ingest([entry({ doi, eprint: arxiv })]);
  const merged = works.get(id, current);
  assert.deepEqual([merged.title, merged.venue, merged.fields.volume, merged.fields.pages], ['Final title', 'Final venue', '3', undefined]);
});

test('bridging two works merges edits, tags, collections and identities atomically and keeps old ids usable', t => {
  const { file, open, current } = fixture(t), { works } = open();
  const earlier = entry({ title: 'A third work without an identifier', year: '2020' });
  const preprint = entry({ title: 'Early results from the field', eprint: arxiv, year: '2021' });
  const article = entry({ title: 'Final results from the field', doi, year: '2022', pages: '1--20' });
  const [older, a, b] = works.ingest([earlier, preprint, article]);
  works.edit(a, { tags: ['one', 'both'], title: 'My title' });
  works.edit(b, { tags: ['both', 'two'], year: 2024 });
  works.collect(a, 'a', true, current);
  works.collect(b, 'a', true, current);
  works.collect(b, 'b', true, current);
  const bridge = entry({ doi, eprint: arxiv });
  const db = new DatabaseSync(file);
  db.exec("CREATE TRIGGER refuse BEFORE DELETE ON works BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
  assert.throws(() => works.ingest([bridge]), /interrupted/);
  assert.equal(works.resolve(b), b);
  assert.deepEqual(works.get(a, current).collectedFor.map(p => p.id), ['a']);
  db.exec('DROP TRIGGER refuse');
  db.close();
  assert.deepEqual(works.ingest([bridge, article, preprint]), [a, a, a]);
  const work = works.get(b, current);
  assert.equal(work.id, a);
  assert.deepEqual(work.tags, ['one', 'both', 'two']);
  assert.deepEqual(work.collectedFor.map(p => p.id), ['a', 'b']);
  assert.deepEqual([work.title, work.year, work.doi, work.arxiv, work.fields.pages], ['My title', 2024, doi, arxiv, '1--20']);
  // The survivor can itself be retired by another bridge.
  assert.deepEqual(works.ingest([entry({ ...earlier.fields, doi })]), [older]);
  const reopened = open().works;
  assert.equal(reopened.resolve(b), older);
  assert.equal(reopened.resolve(a), older);
  assert.throws(() => reopened.edit(b, { venue: 'Journal' }), { code: 'WORK_CHANGED' });
  reopened.edit(older, { venue: 'Journal' });
  assert.equal(reopened.get(older, current).venue, 'Journal');
  assert.deepEqual(reopened.ingest([article, preprint, bridge]), [older, older, older]);
  assert.throws(() => reopened.delete(b, current), { code: 'WORK_CHANGED' });
  reopened.delete(older, current);
  assert.equal(reopened.resolve(a), undefined);
  assert.equal(reopened.resolve(b), undefined);
  assert.equal(reopened.resolve(older), undefined);
});

test('a shared title cannot merge different exact identities, even when both already have works', t => {
  const { open, current } = fixture(t), { works } = open();
  const title = 'An identical paper title', year = '2001';
  const entries = [entry({ title, year, doi }), entry({ title, year, doi: '10.1234/other' }),
    entry({ title, year, eprint: arxiv }), entry({ title, year, eprint: '2001.11111' })];
  const ids = works.ingest(entries);
  assert.equal(new Set(ids).size, 4);
  assert.deepEqual(works.ingest(entries), ids);
  assert.throws(() => works.edit(ids[0], { doi: '10.1234/other', tags: ['changed'] }), /already has/);
  assert.deepEqual(works.get(ids[0], current).tags, []);
  const short = entry({ title: 'X' });
  assert.equal(works.ingest([short])[0], works.ingest([entry(short.fields, 'another-key')])[0]);
  assert.notEqual(works.ingest([short])[0], works.ingest([entry({ title: 'Y' })])[0]);
});

test('a bad DOI/arXiv bridge cannot merge publications or a third title match, in either order', t => {
  for (const reverse of [false, true]) {
    const { open, current } = fixture(t), { works } = open();
    const title = 'A third title-only record';
    const a = entry({ doi, eprint: arxiv }), b = entry({ doi: '10.1000/b' }), third = entry({ title });
    const inputs = [a, b, third];
    if (reverse) inputs.reverse();
    const ids = works.ingest(inputs);
    const bad = entry({ title, doi: b.fields.doi, eprint: arxiv });
    const [id] = works.ingest([bad]);
    assert.equal(id, ids[inputs.indexOf(b)]);
    assert.equal(works.get(id, current).arxiv, null);
    assert.deepEqual(works.ingest(inputs), ids);
    assert.deepEqual(works.ingest([entry({ eprint: arxiv }), third, bad]), [ids[inputs.indexOf(a)], ids[inputs.indexOf(third)], id]);
    // Even an entry carrying only a preprint DOI must compare the
    // publication DOIs of the two works it would join.
    const preprint = '10.48550/arXiv.2402.99999';
    works.ingest([entry({ doi: b.fields.doi, eprint: '2402.99999' }), entry({ doi: preprint })]);
    assert.deepEqual(works.ingest([entry({ doi: preprint, eprint: arxiv })]), [id]);
    assert.deepEqual(works.ingest(inputs), ids);
    // The first time a new DOI occurs, the pre-existing arXiv owner is also protected.
    const [another] = works.ingest([entry({ doi: '10.1000/new', eprint: arxiv })]);
    assert.ok(!ids.includes(another));
    assert.equal(works.get(another, current).arxiv, null);
    assert.equal(works.aliases().size, 0);
  }
});

test('an arXiv DOI allows a preprint, publication and unclaimed title to merge in either order', t => {
  for (const reverse of [false, true]) {
    const { open, current } = fixture(t), { works } = open();
    const title = 'A title known only to the bibliography';
    const inputs = [entry({ doi: '10.48550/arXiv.' + arxiv }), entry({ doi }), entry({ title })];
    if (reverse) inputs.reverse();
    const ids = works.ingest(inputs);
    assert.equal(new Set(ids).size, 3);
    const [id] = works.ingest([entry({ doi, eprint: arxiv, title })]);
    assert.ok(ids.every(earlier => works.resolve(earlier) === id));
    assert.equal(works.get(id, current).doi, doi);
    assert.equal(works.get(id, current).arxiv, arxiv);
    assert.deepEqual(works.ingest(inputs), [id, id, id]);
  }
});

test('correcting or clearing a strong identifier detaches older entries even with the same title', t => {
  for (const [field, wrong, right] of [['doi', doi, '10.1234/correct'], ['arxiv', arxiv, '2401.99999']] as const) {
    for (const correction of [right, null]) {
      const { open, current } = fixture(t), { works } = open();
      const title = 'Identical title before and after the correction';
      const stale = entry({ title, [field]: wrong });
      const [id] = works.ingest([stale]);
      works.edit(id, { [field]: correction, tags: ['mine'] });
      const [separate] = works.ingest([stale]);
      assert.notEqual(separate, id);
      assert.deepEqual(works.ingest([entry({ [field]: wrong }), stale]), [separate, separate]);
      const reopened = open().works;
      assert.deepEqual(reopened.ingest([stale]), [separate]);
      const [titleOnly] = reopened.ingest([entry({ title })]);
      // Clearing the identifier leaves a precise title-only export. With
      // two differently identified records, neither is a safe guess.
      if (correction === null) assert.equal(titleOnly, id);
      else assert.ok(![id, separate].includes(titleOnly));
      assert.equal(reopened.get(id, current)[field], correction);
      assert.deepEqual(reopened.get(id, current).tags, ['mine']);
      assert.deepEqual(reopened.get(separate, current).tags, []);
      if (correction) assert.deepEqual(reopened.ingest([entry({ [field]: correction })]), [id]);
    }
  }
  const { open, current } = fixture(t), { works } = open();
  const old = entry({ doi: '10.48550/arXiv.' + arxiv });
  const [id] = works.ingest([old]);
  works.edit(id, { arxiv: '2401.99999' });
  assert.equal(works.get(id, current).doi, null);
  const [separate] = works.ingest([old]);
  assert.notEqual(separate, id);
  assert.deepEqual(works.ingest([entry({ eprint: arxiv }), old]), [separate, separate]);
});

test('an arXiv correction moves the upload atomically and prevents the old entry from reclaiming it by title', async t => {
  const { open, current } = fixture(t), shelf = open();
  const original = entry({ ...common, eprint: arxiv });
  const [id] = shelf.works.ingest([original, entry({ eprint: '2401.99999' })]);
  const { hash } = await shelf.add(Buffer.from('%PDF-1.4\nmine'), [original], original.id);
  await shelf.idle();
  const before = shelf.works.get(id, current), keys = shelf.works.pdfIdentities(id);
  assert.throws(() => shelf.works.edit(id, { arxiv: '2401.99999' }), { code: 'WORK_IDENTIFIER_CONFLICT' });
  assert.deepEqual(shelf.works.get(id, current), before);
  assert.deepEqual(shelf.works.pdfIdentities(id), keys);
  shelf.works.edit(id, { arxiv: '2401.99998' });
  assert.equal(shelf.pdfOf(original), null);
  const [released] = shelf.works.ingest([original]);
  assert.equal(shelf.works.pdf(released), null);
  assert.equal(shelf.works.pdf(id)?.hash, hash);
});

test('giving a preprint its published DOI keeps the papers that cite the preprint', t => {
  const { open, current } = fixture(t), { works } = open();
  const preprint = entry({ doi: '10.48550/arXiv.' + arxiv, title: 'A preprint that was published later' });
  const [id] = works.ingest([preprint]);
  works.edit(id, { doi });
  assert.deepEqual(works.ingest([preprint, entry({ eprint: arxiv }), entry({ doi })]), [id, id, id]);
  const reopened = open().works;
  assert.deepEqual(reopened.ingest([preprint]), [id]);
  assert.deepEqual([reopened.get(id, current).doi, reopened.get(id, current).arxiv], [doi, arxiv]);
  // Naming another preprint, or clearing both identifiers, still releases the old one.
  reopened.edit(id, { arxiv: '2401.99999' });
  const [stale] = reopened.ingest([preprint]);
  assert.notEqual(stale, id);
  reopened.edit(id, { doi: null, arxiv: null });
  assert.deepEqual(reopened.ingest([preprint]), [stale]);
});

test('metadata preserves TeX and extra fields, verified values beat the bibliography and explicit edits stay authoritative', t => {
  const { open, current } = fixture(t), { works } = open();
  const bib = entry({ title: 'My {GPU} paper', author: 'Curie, Marie and Doe, John', year: '2019', journal: 'J', doi, pages: '67--89', volume: '2' });
  const [id] = works.ingest([bib]);
  const work = works.get(id, current);
  assert.equal(work.fields.title, 'My {GPU} paper');
  assert.deepEqual(work.authors, ['Marie Curie', 'John Doe']);
  const checked: LibraryInput = { ...bib, check: { status: 'verified', via: 'doi', checked: 200, differences: [], unavailable: [],
    record: { source: 'crossref', title: 'Verified', authors: ['Marie Curie'], year: 2021, venue: 'Journal', doi, url: 'https://doi.org/' + doi } } };
  works.ingest([checked, bib]);
  const verified = works.get(id, current);
  assert.deepEqual([verified.title, verified.authors, verified.year, verified.venue, verified.fields.journal], ['Verified', ['Marie Curie'], 2021, 'Journal', 'Journal']);
  works.edit(id, { title: 'Author title', authors: [], year: null, tags: [' math ', 'math'], fields: { volume: '3', pages: null } });
  const edited = works.get(id, current);
  assert.deepEqual(edited.tags, ['math']);
  assert.deepEqual([edited.title, edited.authors, edited.year, edited.fields.volume, edited.fields.pages], ['Author title', [], null, '3', undefined]);
  assert.deepEqual(works.ingest([bib, checked]), [id, id]);
  assert.deepEqual(works.get(id, current), edited);
  const again = open().works;
  again.ingest([{ ...checked, check: { ...checked.check!, checked: 300, record: { ...checked.check!.record!, title: 'Another title', venue: 'New Journal' } } }]);
  assert.equal(again.get(id, current).title, 'Author title');
  assert.equal(again.get(id, current).venue, 'New Journal');
  assert.equal(again.get(id, current).year, null);
});

test('family names follow BibTeX, and a verified record keeps how the bibliography spells an unchanged name', t => {
  assert.deepEqual(familyNames(String.raw`Garc{\'\i}a M{\'a}rquez, Gabriel and Jan van der Berg and {World Health Organization} and Smith, Jr., John and Donald~E. Knuth and others`),
    ['García Márquez', 'van der Berg', 'World Health Organization', 'Smith', 'Knuth', 'others']);
  assert.deepEqual([familyNames('{Johnson and Johnson, Inc.}'), familyNames(String.raw`The {\LaTeX{} Project Team}`), familyNames('')], [['Johnson and Johnson, Inc.'], ['LaTeX Project Team'], []]);
  assert.equal(readable(String.raw`The {\TeX}book and \emph{\LaTeX: A System}`), 'The TeXbook and LaTeX: A System');
  const { open, current } = fixture(t), { works } = open();
  const bib = entry({ title: 'A report on names', author: '{World Health Organization} and García Márquez, Gabriel and Doe, J.', year: '2020', doi });
  const [id] = works.ingest([{ ...bib, check: { status: 'verified', via: 'doi', checked: 200, differences: [], unavailable: [],
    record: { source: 'crossref', title: 'A report on names', authors: ['World Health Organization', 'Gabriel García Márquez', 'Jane Doe'], year: 2020, venue: null, doi, url: 'https://doi.org/' + doi } } }]);
  const work = works.get(id, current);
  assert.deepEqual(work.authors, ['World Health Organization', 'Gabriel García Márquez', 'Jane Doe']);
  assert.equal(work.fields.author, '{World Health Organization} and García Márquez, Gabriel and Jane Doe');
});

test('search covers metadata and tags, and cursor order survives inserts, deletions and edits to the sort field', async t => {
  const { open, current } = fixture(t), { works } = open();
  const ids = works.ingest(['A', 'B', 'C', 'D'].map((title, i) =>
    entry({ title, year: String(2001 + i), doi: doi + i, ...(i === 0 && { author: 'René Test', journal: 'Computing' }) })));
  works.edit(ids[0], { tags: ['Important'] });
  for (const q of ['renÉ', '2001', 'Computing', 'important']) {
    assert.deepEqual((await works.list({ q }, current)).works.map(w => w.id), [ids[0]]);
  }
  assert.deepEqual((await works.list({ tag: 'Important' }, current)).works.map(w => w.id), [ids[0]]);
  const query = { sort: 'title', limit: 1 } as const;
  const first = await works.list(query, current);
  assert.equal(first.works[0].title, 'A');
  assert.equal(first.total, 4);
  works.edit(ids[0], { title: 'Z' });
  works.edit(ids[3], { title: '0' });
  works.delete(ids[1], current);
  works.ingest([entry({ title: 'AA', doi: '10.1234/new' }), entry({ title: 'BB', doi: '10.1234/another' })]);
  assert.equal((await works.list(query, current)).total, 5);
  const second = await works.list({ ...query, cursor: first.nextCursor! }, current);
  assert.equal(second.total, first.total);
  assert.equal(second.works[0].id, ids[2]);
  const third = await works.list({ ...query, cursor: second.nextCursor! }, current);
  assert.equal(third.total, first.total);
  assert.equal(third.works[0].id, ids[3]);
  assert.equal(third.nextCursor, null);
  await assert.rejects(works.list({ ...query, q: 'different', cursor: first.nextCursor! }, current), /Invalid library cursor/);
});

test('search accepts DOI and arXiv links after an identifier correction', async t => {
  const { open, current } = fixture(t), first = open().works;
  const [id] = first.ingest([entry({ doi: '10.1000/old', eprint: arxiv })]);
  first.edit(id, { doi, tags: ['saved'] });
  const before = first.get(id, current);
  const works = open().works;
  for (const q of [doi, 'doi:' + doi, 'https://doi.org/' + doi.toUpperCase() + '?source=example', arxiv, 'arXiv:' + arxiv + 'v2',
    'https://arxiv.org/abs/' + arxiv, 'arxiv.org/pdf/' + arxiv + 'v1.pdf', 'https://doi.org/10.48550/arXiv.' + arxiv]) {
    const page = await works.list({ q }, current);
    assert.deepEqual(page.works, [before], q);
    assert.equal(page.total, 1);
  }
  assert.notEqual(works.ingest([entry({ doi: '10.1000/old' })])[0], id);
  assert.deepEqual(open().works.get(id, current), before);
});

test('tag routes preserve case, add to existing tags, count works once and report failures by requested id', async t => {
  const { open, current } = fixture(t), shelf = open(), { works } = shelf;
  const [id, alias, other] = works.ingest([entry({ doi }), entry({ eprint: arxiv }), entry({ doi: '10.1234/b' })]);
  works.ingest([entry({ doi, eprint: arxiv })]);
  const app = fastify();
  registerLibraryWorkRoutes(app, () => shelf, async () => current);
  t.after(() => app.close());
  const base = '/api/library/works/';
  const patch = await app.inject({ method: 'PATCH', url: base + id + '?updatedAt=' + works.get(id, current).updatedAt, payload: { tags: [' Zebra ', 'alpha', 'alpha', 'Alpha'] } });
  assert.deepEqual(patch.json().tags, ['Zebra', 'alpha', 'Alpha']);
  const add = (workIds: string[], tags: string[]) => app.inject({ method: 'POST', url: base + 'tags', payload: { workIds, tags } });
  const result = await add([alias, 'missing', other, alias], [' beta ', 'beta', 'Alpha']);
  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.json().updated, [alias, other]);
  assert.deepEqual(result.json().failed.map((f: { id: string }) => f.id), ['missing']);
  assert.ok(result.json().failed[0].error);
  const saved = works.get(alias, current);
  assert.deepEqual(saved.tags, ['Zebra', 'alpha', 'Alpha', 'beta']);
  assert.deepEqual(works.get(other, current).tags, ['beta', 'Alpha']);
  await add([id], ['beta']);
  assert.deepEqual(works.get(id, current), saved);
  const { tags } = (await app.inject({ method: 'GET', url: '/api/library/tags' })).json();
  assert.deepEqual(tags.map((tag: { name: string }) => tag.name.toLowerCase()), ['alpha', 'alpha', 'beta', 'zebra']);
  assert.deepEqual(Object.fromEntries(tags.map(({ name, works }: { name: string; works: number }) => [name, works])),
    { alpha: 1, Alpha: 2, beta: 2, Zebra: 1 });
  assert.equal((await works.list({ tag: 'alpha' }, current)).total, 1);
  assert.equal((await works.list({ q: 'beta' }, current)).total, 2);
  assert.equal((await add([id], [' '])).statusCode, 400);
  assert.equal((await add([], ['tag'])).statusCode, 400);
});

test('collection membership follows current citations and can be removed while hidden', async t => {
  const { open, current } = fixture(t), shelf = open(), { works } = shelf;
  const [both, cited, collected] = works.ingest([doi, doi + '2', doi + '3'].map(doi => entry({ doi })));
  for (const id of [both, collected]) works.collect(id, 'a', true, current);
  for (const id of [both, cited]) current.cited.set(id, [{ id: 'a', name: 'A', keys: ['key'] }]);
  const app = fastify();
  registerLibraryWorkRoutes(app, () => shelf, async () => current);
  t.after(() => app.close());
  const page = (query: string) => app.inject({ method: 'GET', url: '/api/library/works?' + query });
  for (const invalid of ['relation=cited', 'relation=collected&projectId=', 'projectId=a&relation=unknown']) {
    assert.equal((await page(invalid)).statusCode, 400);
  }
  assert.equal((await page('projectId=a')).json().total, 3);
  const first = (await page('projectId=a&relation=cited&limit=1')).json();
  assert.equal(first.total, 2);
  assert.deepEqual(first.works[0].collectedFor, []);
  assert.equal((await page('projectId=a&relation=collected&cursor=' + first.nextCursor)).statusCode, 400);
  const list = async () => (await page('projectId=a&relation=collected')).json();
  assert.deepEqual((await list()).works.map((w: { id: string }) => w.id), [collected]);
  current.cited.delete(both);
  assert.equal((await list()).total, 2);
  current.cited.set(both, [{ id: 'a', name: 'A', keys: ['key'] }]);
  works.collect(both, 'a', false, current);
  current.cited.delete(both);
  assert.equal((await list()).total, 1);
});

test('PDF totals reflect files on disk, including missing links beyond the first page', async t => {
  const { open, current } = fixture(t), shelf = open(), { works } = shelf;
  const inputs = [doi, doi + '2', doi + '3'].map((doi, i) => entry({ doi }, String(i)));
  const ids = works.ingest(inputs);
  for (const input of inputs.slice(0, 2)) await shelf.add(Buffer.from('%PDF-1.4\n' + input.key), inputs, input.id);
  await shelf.idle();
  const first = await works.list({ hasPdf: true, limit: 1 }, current);
  assert.equal(first.total, 2);
  assert.equal(first.works[0].id, ids[1]);
  assert.equal((await works.list({ hasPdf: false }, current)).total, 1);
  fs.unlinkSync(shelf.file(works.pdf(ids[0])!.hash)!);
  const second = await works.list({ hasPdf: true, cursor: first.nextCursor! }, current);
  assert.equal(second.total, 2);
  assert.deepEqual(second.works, []);
  assert.equal((await works.list({ hasPdf: true }, current)).total, 1);
  assert.equal((await works.list({ hasPdf: false }, current)).total, 2);
});

test('identifier edits remap unchanged papers and an unreadable bibliography prevents unsafe deletion', async t => {
  const { dir, open } = fixture(t), shelf = open(), index = new LibraryIndex(), app = fastify();
  const root = path.join(dir, 'paper'), bib = path.join(root, 'refs.bib');
  fs.mkdirSync(root);
  execFileSync('git', ['init', '-q'], { cwd: root });
  fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\\begin{document}\\bibliography{refs}\\end{document}\n');
  fs.writeFileSync(bib, '@article{key,title={The same long title},doi={' + doi + '}}\n');
  const paper = { id: 'a', name: 'Paper A', path: root, createdAt: 0 };
  const current = (verify = false) => index.current([paper], shelf.works, { lookup: () => ({ checks: {}, pending: 0 }) }, verify);
  registerLibraryWorkRoutes(app, () => shelf, current);
  try {
    const base = '/api/library/works';
    const list = async () => (await app.inject({ method: 'GET', url: base + '?projectId=a&relation=cited' })).json();
    const [original] = (await list()).works;
    const corrected = '10.1234/corrected';
    const response = await app.inject({ method: 'PATCH', url: base + '/' + original.id + '?updatedAt=' + original.updatedAt, payload: { doi: corrected } });
    assert.deepEqual(response.json().citedBy, []);
    const [stale] = (await list()).works;
    assert.notEqual(stale.id, original.id);
    assert.equal(stale.doi, doi);
    assert.deepEqual((await list()).works, [stale]);
    fs.unlinkSync(bib);
    const url = base + '/' + stale.id + '?updatedAt=' + stale.updatedAt;
    const result = await app.inject({ method: 'DELETE', url });
    assert.equal(result.statusCode, 409);
    assert.equal(result.json().code, 'WORK_REFERENCES_UNAVAILABLE');
    assert.match(result.json().message, /Paper A/);
    fs.writeFileSync(bib, '@article{key,title={The same long title},doi={' + corrected + '}}\n');
    assert.equal((await list()).works[0].id, original.id);
    assert.equal((await app.inject({ method: 'DELETE', url })).statusCode, 200);
  } finally { await app.close(); await index.stop(); }
});
