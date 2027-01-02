import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { readVault } from '../src/server/knowledge/obsidian.ts';
import { scanVault } from '../src/server/knowledge/sources.ts';
import { readZoteroLocalApi, LOCAL_API, type LocalGet } from '../src/server/zotero-local.ts';
import { Library } from '../src/server/library.ts';
import { libraryReport } from '../src/server/references.ts';
import type { ZoteroItem } from '../src/server/zotero.ts';

function fixture(t: import('node:test').TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-native-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

test('Obsidian CLI uses the configured vault, exact paths and unmodified note bytes, and fills in missing files', async t => {
  const root = fixture(t), vault = path.join(root, '写作 Notes');
  fs.mkdirSync(path.join(vault, '.obsidian'), { recursive: true });
  fs.writeFileSync(path.join(vault, '.obsidian', 'private.md'), 'excluded');
  fs.writeFileSync(path.join(vault, '标签 & title.md'), 'disk\n');
  fs.writeFileSync(path.join(vault, 'new.md'), 'not indexed');
  fs.writeFileSync(path.join(vault, 'broken.md'), 'safe fallback');
  fs.writeFileSync(path.join(vault, 'crlf.md'), '原文\r\n');
  fs.writeFileSync(path.join(root, 'outside.md'), 'outside');
  const commands: string[][] = [];
  const result = await readVault(vault, async args => {
    commands.push(args);
    if (args[1] === 'vault') return vault + '\r\n';
    if (args[1] === 'files') return '标签 & title.md\n../outside.md\n.obsidian/private.md\nbroken.md\ncrlf.md\n';
    if (args[2] === 'path=broken.md') throw new Error('not ready');
    if (args[2] === 'path=crlf.md') return '原文\r\n\r\n';
    return 'live\n\n';
  });
  assert.deepEqual(commands.slice(0, 2), [['vault=写作 Notes', 'vault', 'info=path'], ['vault=写作 Notes', 'files', 'ext=md']]);
  assert.deepEqual(commands.slice(2).map(args => args[2]).sort(), ['path=broken.md', 'path=crlf.md', 'path=标签 & title.md']);
  assert.deepEqual(Object.fromEntries(result.map(note => [note.path, note.raw])), {
    '标签 & title.md': 'live\n', 'new.md': 'not indexed', 'broken.md': 'safe fallback', 'crlf.md': '原文\r\n',
  });
  assert.equal(fs.readFileSync(path.join(vault, '标签 & title.md'), 'utf8'), 'disk\n');
});

test('an unavailable CLI, a different vault or invalid output leaves the folder import intact', async t => {
  const root = fixture(t), vault = path.join(root, 'one', 'notes'), other = path.join(root, 'two', 'notes');
  fs.mkdirSync(vault, { recursive: true });
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(vault, 'a.md'), 'local');
  const baseline = scanVault(vault);
  let calls = 0;
  assert.deepEqual(await readVault(vault, async () => { calls++; return other; }), baseline);
  assert.equal(calls, 1);
  assert.deepEqual(await readVault(vault, async () => { throw new Error('timeout'); }), baseline);
  assert.deepEqual(await readVault(vault, async args => args[1] === 'vault' ? vault : args[1] === 'files' ? 'a.md' : 'Error: missing'), baseline);
  await assert.rejects(readVault(path.join(root, 'gone'), async () => other), /unavailable/);
});

const work = { key: 'ITEM0001', itemType: 'journalArticle', title: 'Native source', citationKey: 'native2026', DOI: '10.1234/test' };
const attachment = { key: 'ATT00001', itemType: 'attachment', parentItem: work.key, filename: 'test file.pdf', contentType: 'application/pdf', linkMode: 'imported_file' };
const note = { key: 'NOTE0001', itemType: 'note', parentItem: work.key, note: '<p>Desktop note</p>' };
const highlight = { key: 'ANNO0001', itemType: 'annotation', parentItem: attachment.key, annotationText: 'Quote', annotationColor: '#ffd400', annotationPosition: '{"pageIndex":2}' };
const response = (data: object[], total = data.length, version = '2') => Response.json(data.map(data => ({ data })), {
  headers: { 'Total-Results': String(total), 'Last-Modified-Version': version },
});

test('Zotero Local API reads paginated notes, search fields and managed PDFs with no SQLite profile or Web API credentials', async t => {
  const root = fixture(t), file = path.join(root, 'storage', attachment.key, attachment.filename);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '%PDF-1.4\n');
  const requests: [string, RequestInit][] = [];
  const get: LocalGet = async (url, init) => {
    requests.push([url, init]);
    if (url.endsWith('/file/view/url')) return new Response(pathToFileURL(file).href);
    if (url.includes('/collections?')) return response([{ key: 'COLL0001', name: 'Research' }]);
    if (url.endsWith('start=2')) return response([note, { ...work, tags: [{ tag: 'Topic' }], creators: [{ lastName: 'Smith' }], collections: ['COLL0001'] }], 4);
    return response([highlight, attachment], 4);
  };
  const local = await readZoteroLocalApi(undefined, () => [], get);
  assert.equal(local.dataDir, root);
  assert.equal(requests.length, 4);
  for (const [url, options] of requests) {
    assert.ok(url.startsWith('http://127.0.0.1:23119/api/users/0/'));
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(new Headers(options.headers).has('Zotero-API-Key'), false);
    assert.ok(options.signal);
  }
  const [item] = local.items;
  assert.deepEqual(item.searchTerms, ['Smith', 'Topic', 'Research']);
  assert.equal(item.doi, work.DOI);
  assert.deepEqual(item.pdfs, [file]);
  assert.equal(item.annotations?.[0].page, '3');
  assert.equal(item.annotations?.[0].color, 'yellow');
  assert.equal(item.notes?.[0].html, note.note);
});

test('bibliography matching prefers a local API PDF without starting a cloud lookup or refetching on polls', async t => {
  const folder = fixture(t), root = path.join(folder, 'paper');
  fs.mkdirSync(root);
  execFileSync('git', ['init', '-q'], { cwd: root });
  fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nSee \\cite{article}.\n\\bibliography{refs}\n\\end{document}\n');
  fs.writeFileSync(path.join(root, 'refs.bib'), '@article{article, title={Native source}, doi={10.1234/test}}\n');
  const file = path.join(folder, 'storage', attachment.key, attachment.filename);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '%PDF-1.4\nNative source');
  const calls: string[] = [];
  const library = new Library(path.join(folder, 'data'), {
    snapshots: { run: async () => ({ key: 'example', lines: [{ id: 'p1-l1', page: 0, text: 'Native source', rect: [0, 0, 1, 1] }] }) },
    findZotero: () => null,
    localApi: async url => {
      calls.push(url);
      return url.endsWith('/file/view/url') ? new Response(pathToFileURL(file).href) : response([work, attachment]);
    },
    fetch: async url => { calls.push(String(url)); throw new Error('Unexpected cloud access'); },
  });
  try {
    const report = (poll: boolean) => libraryReport(root, { online: false, zotero: true, start: !poll, poll }, library);
    await report(false);
    await library.idle();
    const result = await report(true);
    assert.equal(result.library.entries['refs.bib#article'].pdf?.source, 'zotero');
    assert.equal(calls.length, 2);
    assert.ok(calls.every(url => url.startsWith(LOCAL_API)));
  } finally { library.stop(); }
});

test('Zotero supplements keep local group IDs, Better BibTeX keys, linked files and the previous notes fingerprint', async () => {
  const personal: ZoteroItem = { key: work.key, libraryID: 1, title: 'SQLite', doi: null, year: null, arxiv: null,
    citationKeys: ['fromBBT'], pdfs: ['linked.pdf'], notes: [{ key: '4', title: 'Heading', html: note.note }] };
  const group = { ...personal, libraryID: 5, groupID: 987, title: 'Previous group', citationKeys: ['anotherKey'] };
  const calls: string[] = [];
  const result = await readZoteroLocalApi(undefined, () => [personal, group], async url => {
    calls.push(url);
    return url.startsWith(LOCAL_API + 'groups/987/') ? response([{ ...work, title: 'Native group' }]) : response([work, note]);
  });
  assert.equal(calls.length, 2);
  assert.equal(result.items[0].title, work.title);
  assert.deepEqual(result.items[0].citationKeys, ['native2026', 'fromBBT']);
  assert.deepEqual(result.items[0].pdfs, personal.pdfs);
  assert.deepEqual(result.items[0].notes, personal.notes);
  assert.equal(result.items[1].libraryID, 5);
  assert.equal(result.items[1].title, 'Native group');
});

test('native readers reject torn pages and never follow an attachment URL to an unrelated file', async t => {
  const folder = fixture(t), outside = path.join(folder, 'private.pdf');
  fs.writeFileSync(outside, '%PDF-1.4\n');
  await assert.rejects(readZoteroLocalApi(undefined, () => [], async url => url.endsWith('start=0') ? response([work], 2) : response([note], 2, '3')), { cause: 'Zotero changed during the read.' });
  await assert.rejects(readZoteroLocalApi(undefined, () => [], async () => response([work], 2)), { cause: 'Invalid Zotero item.' });
  const result = await readZoteroLocalApi(undefined, () => [], async url => url.endsWith('/file/view/url')
    ? new Response(pathToFileURL(outside).href) : response([work, attachment]));
  assert.deepEqual(result.items[0].pdfs, []);
});

test('a replaced file cannot be read through the disk fallback during a CLI scan', async t => {
  const root = fixture(t), file = path.join(root, 'work.md');
  fs.writeFileSync(file, 'original');
  await assert.rejects(readVault(root, async args => {
    if (args[1] === 'vault') return root;
    if (args[1] === 'files') return 'work.md';
    fs.writeFileSync(file, 'changed during read');
    throw new Error('CLI stopped');
  }), /unavailable/);
});

test('a library from another profile cannot supply data even when an item key matches', async t => {
  const root = fixture(t), chosen = path.join(root, 'one'), actual = path.join(root, 'two');
  const relative = path.join('storage', attachment.key, attachment.filename);
  const file = path.join(chosen, relative);
  fs.mkdirSync(chosen);
  fs.mkdirSync(actual);
  const saved: ZoteroItem = { key: work.key, libraryID: 1, title: 'A', citationKeys: [], doi: null, year: 2026, arxiv: null, pdfs: [file],
    attachments: [{ key: attachment.key, itemKey: work.key, libraryID: 1, file }] };
  await assert.rejects(readZoteroLocalApi(chosen, () => [saved], async () => response([{ ...work, key: 'OTHER123' }])), { cause: 'Different Zotero library.' });
  await assert.rejects(readZoteroLocalApi(chosen, () => [], async () => response([work])), { cause: 'Cannot identify the running Zotero profile.' });
  await assert.rejects(readZoteroLocalApi(chosen, () => [saved], async url => url.endsWith('/file/view/url')
    ? new Response(pathToFileURL(path.join(actual, relative)).href) : response([work, attachment])), { cause: 'Different Zotero data directory.' });
});

test('a temporarily unavailable native-only attachment cannot be confirmed as removed', async t => {
  const root = fixture(t), file = path.join(root, 'storage', attachment.key, attachment.filename);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '%PDF-1.4');
  let online = true;
  const library = new Library(root, {
    snapshots: { run: async (): Promise<never> => { throw new Error('unused'); } },
    findZotero: () => null,
    localApi: async url => url.endsWith('/file/view/url')
      ? (online ? new Response(pathToFileURL(file).href) : new Response(null, { status: 503 })) : response([work, attachment]),
  });
  try {
    await library.refreshLocalZotero();
    assert.equal(library.zoteroStatus().local.state, 'ready');
    const [choice] = library.knowledgeItems();
    assert.equal(choice.externalId, 'local:1/ITEM0001/ATT00001');
    assert.equal((await library.knowledgeZoteroSource(choice.id)).file, file);
    online = false;
    await library.refreshLocalZotero(true);
    assert.equal(library.canConfirmLocalRemoval(choice.externalId), false);
    online = true;
    await library.refreshLocalZotero(true);
    assert.equal(library.knowledgeItems()[0].id, choice.id);
  } finally { library.stop(); }
});

test('the desktop snapshot is shared, disabled immediately, and never used for a different chosen profile', async t => {
  const root = fixture(t);
  const snapshots = { run: async (): Promise<never> => { throw new Error('unused'); } };
  let release!: (response: Response) => void;
  const ready = new Promise<Response>(resolve => { release = resolve; });
  let calls = 0;
  const library = new Library(root, { snapshots, findZotero: () => null, localApi: async () => { calls++; return ready; } });
  try {
    const pending = Promise.all([library.refreshLocalZotero(), library.refreshLocalZotero()]);
    library.setUseZotero(false);
    release(response([work, note]));
    await pending;
    await library.refreshLocalZotero(true);
    assert.equal(calls, 1);
    assert.deepEqual(library.knowledgeItems(), []);
    library.setUseZotero(true);
    fs.writeFileSync(path.join(root, 'zotero.sqlite'), '');
    library.setZoteroDir(root);
    await library.refreshLocalZotero(true);
    assert.equal(calls, 1);
  } finally { library.stop(); }
});
