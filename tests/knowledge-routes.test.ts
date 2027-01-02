import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { buildApp, gitQueue } from '../src/server/app.ts';
import { Library } from '../src/server/library.ts';
import { Manuscripts } from '../src/server/manuscript.ts';
import { Store } from '../src/server/store.ts';
import { Workspace } from '../src/server/workspace.ts';
import type { ReviewSnapshot } from '../src/server/ai-review.ts';

const temporary = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `papilot-${name}-`));
const pdf = (...pages: string[]) => Buffer.from(`%PDF-1.4\n${pages.join('\n\f\n')}`);
async function textPdf(...lines: string[]) {
  const document = await PDFDocument.create();
  const page = document.addPage([320, 240]);
  const font = await document.embedFont(StandardFonts.Helvetica);
  lines.forEach((line, index) => page.drawText(line, { x: 20, y: 200 - index * 24, size: 12, font }));
  return Buffer.from(await document.save());
}
const snapshots = {
  async run(file: string, key = 'key'): Promise<ReviewSnapshot> {
    const lines: ReviewSnapshot['lines'] = [];
    fs.readFileSync(file, 'latin1').split('\n').slice(1).reduce((page, text) => {
      if (text === '\f') return page + 1;
      if (text.trim()) lines.push({ id: `p${page + 1}-l${lines.filter(line => line.page === page).length + 1}`, page, text, rect: [0, 0, 1, 1] });
      return page;
    }, 0);
    if (!lines.length) throw new Error('This PDF has no selectable text to review.');
    return { key, lines };
  },
};

function zoteroFixture(home: string, paper: Buffer) {
  const data = path.join(home, 'ZoteroData');
  fs.mkdirSync(path.join(data, 'storage', 'ATT00001'), { recursive: true });
  fs.writeFileSync(path.join(data, 'storage', 'ATT00001', 'paper.pdf'), paper);
  const db = new DatabaseSync(path.join(data, 'zotero.sqlite'));
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE itemTypes(itemTypeID INTEGER PRIMARY KEY, typeName TEXT);
    CREATE TABLE items(itemID INTEGER PRIMARY KEY, itemTypeID INT, libraryID INT, key TEXT);
    CREATE TABLE fields(fieldID INTEGER PRIMARY KEY, fieldName TEXT);
    CREATE TABLE itemDataValues(valueID INTEGER PRIMARY KEY, value);
    CREATE TABLE itemData(itemID INT, fieldID INT, valueID INT);
    CREATE TABLE baseFieldMappings(itemTypeID INT, baseFieldID INT, fieldID INT);
    CREATE TABLE itemAttachments(itemID INTEGER PRIMARY KEY, parentItemID INT, linkMode INT, contentType TEXT, path TEXT);
    CREATE TABLE itemAnnotations(itemID INTEGER PRIMARY KEY, parentItemID INT, type INT, text TEXT, comment TEXT, color TEXT, pageLabel TEXT);
    CREATE TABLE itemNotes(itemID INTEGER PRIMARY KEY, parentItemID INT, note TEXT, title TEXT);
    CREATE TABLE deletedItems(itemID INTEGER PRIMARY KEY);
    INSERT INTO itemTypes VALUES (1, 'journalArticle'), (2, 'attachment'), (3, 'note'), (4, 'annotation');
    INSERT INTO fields VALUES (1, 'title');
    INSERT INTO items VALUES (1, 1, 1, 'ITEM0001'), (2, 2, 1, 'ATT00001'), (3, 4, 1, 'ANN00001'), (4, 3, 1, 'NOTE0001');
    INSERT INTO itemDataValues VALUES (1, 'Rolling Bearing Paper');
    INSERT INTO itemData VALUES (1, 1, 1);
    INSERT INTO itemAttachments VALUES (2, 1, 1, 'application/pdf', 'storage:paper.pdf');
    INSERT INTO itemAnnotations VALUES (3, 2, 0, 'Friction torque matters', 'Key claim', '#ffd400', '4');
    INSERT INTO itemNotes VALUES (4, 1, '<p>Remember <strong>this</strong></p>', 'Reading note');`);
  return { data, db, location: { dataDir: data, base: null } };
}

test('writing-library routes refresh a local Obsidian vault and local Zotero annotations and notes', async () => {
  const root = temporary('kn-route-paper'), dir = temporary('kn-route-data'), home = temporary('kn-route-zotero');
  execFileSync('git', ['init', '-q'], { cwd: root });
  fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\\begin{document}Text.\\end{document}\n');
  const zot = zoteroFixture(home, await textPdf('Rolling Bearing Paper', 'Friction torque'));
  const store = new Store(path.join(dir, 'state.sqlite'));
  class Agent extends EventEmitter { ready = false; async request() { return {}; } start = async () => {}; respond() {} reject() {} close() {} }
  const review = { url: 'http://unused', token: '', get: async () => ({ cursor: 0, feedback: [] }) as any, post: async () => ({ worktree: root }) as any };
  const workspace = new Workspace(store, new Agent() as any, async () => review, { claude: new Agent() as any, antigravity: new Agent() as any });
  (workspace as any).quickReply = async () => ({ reply: '## Analysis\nRolling bearing analysis.', agent: 'mock', model: 'mock' });
  store.saveProject({ id: 'paper', path: root, name: 'Paper', createdAt: 1 });
  let desktopAvailable = true, localCalls = 0;
  const library = new Library(path.join(dir, 'library'), {
    snapshots, findZotero: () => zot.location, fetch: async () => { throw new Error('offline'); },
    localApi: async url => {
      localCalls++;
      if (!desktopAvailable) return new Response(null, { status: 403 });
      if (url.endsWith('/file/view/url')) return new Response(pathToFileURL(path.join(zot.data, 'storage', 'ATT00001', 'paper.pdf')).href);
      return Response.json([
        { data: { key: 'ITEM0001', itemType: 'journalArticle', title: 'Rolling Bearing Paper', citationKey: 'NativeKey' } },
        { data: { key: 'ATT00001', itemType: 'attachment', parentItem: 'ITEM0001', contentType: 'application/pdf', linkMode: 'imported_file', filename: 'paper.pdf' } },
        { data: { key: 'ANN00001', itemType: 'annotation', parentItem: 'ATT00001', annotationText: 'Friction torque matters', annotationComment: 'Key claim', annotationPageLabel: '4', annotationColor: '#ffd400' } },
        { data: { key: 'NOTE0001', itemType: 'note', parentItem: 'ITEM0001', note: '<p>Remember <strong>this</strong></p>' } },
      ]);
    },
  });
  const vault = path.join(dir, 'Vault');
  fs.mkdirSync(vault);
  fs.mkdirSync(path.join(vault, 'notes'));
  fs.mkdirSync(path.join(vault, '.obsidian'));
  const notePath = path.join(vault, 'notes', 'a.md');
  fs.writeFileSync(notePath, '---\ntags: [x]\n---\n# Bearing\n[[Other|alias]] first');
  fs.writeFileSync(path.join(vault, 'empty.md'), '');
  fs.writeFileSync(path.join(vault, 'frontmatter.md'), '---\ntags: [x]\n---\n');
  let cliReads = 0;
  const obsidianCommand = async (args: string[]) => {
    if (args[1] === 'vault') return vault;
    if (args[1] === 'files') return 'notes/a.md';
    cliReads++;
    return fs.readFileSync(notePath, 'utf8') + '\n';
  };
  const app = await buildApp({ listener: { kind: 'local', port: 7274, publicOrigin: '', owner: '' }, store, workspace, manuscripts: new Manuscripts(), csrf: 'csrf', serialGit: gitQueue(), dist: null, version: 'test', connectReview: async () => review, library, obsidianCommand });
  const headers = { host: '127.0.0.1:7274', origin: 'http://127.0.0.1:7274', 'x-papilot-token': 'csrf' };
  const post = async (body: Record<string, unknown>) => app.inject({ method: 'POST', url: '/api/projects/paper/knowledge', headers, payload: body });
  try {
    const opened = await post({ action: 'open' });
    assert.equal(opened.statusCode, 200, opened.body);
    const doc = opened.json().doc as string;
    assert.equal(opened.json().obsidian, null);
    const vaultSet = await post({ action: 'vault', doc, path: vault });
    assert.equal(vaultSet.statusCode, 200, vaultSet.body);
    assert.equal(vaultSet.json().obsidian, fs.realpathSync(vault));
    let checked = await post({ action: 'check', doc });
    assert.equal(cliReads, 1);
    assert.equal(checked.statusCode, 200, checked.body);
    assert.deepEqual(checked.json().changes.map((change: any) => [change.connector, change.status, change.externalId]), [['obsidian', 'added', 'notes/a.md']]);
    const imported = await post({ action: 'import', doc, kind: 'domain', kinds: ['domain'], vault: true, name: 'Vault/notes/a.md', data: fs.readFileSync(notePath).toString('base64') });
    assert.equal(imported.statusCode, 200, imported.body);
    const uploadedId = imported.json().materials.find((item: any) => item.title === 'Vault/notes/a.md').id;
    const snapshot = await post({ action: 'detail', doc, id: uploadedId });
    assert.match(snapshot.json().source, /alias first/);
    assert.doesNotMatch(snapshot.json().source, /tags: \[x\]/);
    // The picker cannot distinguish identical files from two same-named vaults.
    // Only an explicit import from the connected folder opts into updates.
    assert.deepEqual((await post({ action: 'check', doc })).json().changes, checked.json().changes);
    const connected = await post({ action: 'sync', doc, kinds: ['domain'], changes: checked.json().changes });
    assert.equal(connected.statusCode, 200, connected.body);
    const importedId = connected.json().materials.find((item: any) => item.title === 'notes/a.md').id;
    assert.notEqual(importedId, uploadedId);
    let detail = await post({ action: 'detail', doc, id: importedId });
    assert.match(detail.json().source, /alias first/);
    assert.doesNotMatch(detail.json().source, /tags: \[x\]/);
    checked = await post({ action: 'check', doc });
    assert.deepEqual(checked.json().changes, []);
    const waitJob = async () => {
      for (let tries = 0; tries < 200; tries++) {
        const state = await post({ action: 'open', doc });
        const job = state.json().jobs[0];
        if (job?.status === 'done') return state;
        if (job?.status === 'failed') throw new Error(job.error);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      throw new Error('Analysis job did not finish.');
    };
    let estimate = await post({ action: 'estimate', doc, kind: 'domain', ids: [importedId], depth: 'standard', relearn: false });
    assert.equal(estimate.statusCode, 200, estimate.body);
    assert.equal(estimate.json().calls, 1);
    assert.equal((await post({ action: 'learn', doc, kind: 'domain', ids: [importedId], depth: 'standard', version: estimate.json().version, relearn: false, confirm: true })).statusCode, 200);
    assert.equal((await waitJob()).json().materials.find((item: any) => item.id === importedId).stale, 0);
    fs.renameSync(vault, vault + '-off');
    const vaultOff = await post({ action: 'check', doc });
    assert.equal(vaultOff.statusCode, 200, vaultOff.body);
    assert.ok(vaultOff.json().problems.includes('obsidian-unavailable'));
    assert.ok(vaultOff.json().changes.every((change: any) => change.connector !== 'obsidian'));
    fs.renameSync(vault + '-off', vault);
    const beforeEdit = await post({ action: 'detail', doc, id: importedId });
    assert.match(beforeEdit.json().analysis, /Rolling bearing analysis/);
    const edited = await post({ action: 'edit', doc, id: importedId, value: 'Local bearing note.', expected: beforeEdit.json().analysis });
    assert.equal(edited.statusCode, 200, edited.body);
    fs.writeFileSync(notePath, '# Bearing\nUpdated alias second');
    checked = await post({ action: 'check', doc });
    assert.deepEqual(checked.json().changes.map((change: any) => [change.status, change.externalId, change.entries.length]), [['updated', 'notes/a.md', 1]]);
    const previousReads = cliReads;
    const synced = await post({ action: 'sync', doc, kinds: ['domain'], changes: checked.json().changes });
    assert.equal(cliReads, previousReads + 1);
    assert.equal(synced.statusCode, 200, synced.body);
    detail = await post({ action: 'detail', doc, id: importedId });
    assert.match(detail.json().source, /Updated alias second/);
    assert.equal((await post({ action: 'detail', doc, id: uploadedId })).json().source, snapshot.json().source);
    assert.equal(detail.json().analysis, 'Local bearing note.');
    assert.equal(synced.json().materials.find((item: any) => item.id === importedId).stale, 1);
    estimate = await post({ action: 'estimate', doc, kind: 'domain', ids: [importedId], depth: 'standard', relearn: false });
    assert.equal(estimate.statusCode, 200, estimate.body);
    assert.equal(estimate.json().calls, 1);
    const refreshedLearn = await post({ action: 'learn', doc, kind: 'domain', ids: [importedId], depth: 'standard', version: estimate.json().version, relearn: false, confirm: true });
    assert.equal(refreshedLearn.statusCode, 200, refreshedLearn.body);
    assert.equal((await waitJob()).json().materials.find((item: any) => item.id === importedId).stale, 0);
    const passage = detail.json().passages.find((item: any) => item.scope === 'source').body;
    assert.equal((await post({ action: 'pin', doc, id: importedId, scope: 'source', body: passage, on: true })).statusCode, 200);
    detail = await post({ action: 'detail', doc, id: importedId });
    assert.deepEqual(detail.json().pins, [{ scope: 'source', body: passage, once: 0 }]);
    assert.equal((await post({ action: 'pin', doc, id: importedId, scope: 'source', body: passage, on: false })).statusCode, 200);
    assert.equal((await post({ action: 'pin', doc, id: importedId, scope: 'source', body: passage, on: true, once: true })).statusCode, 200);
    detail = await post({ action: 'detail', doc, id: importedId });
    assert.deepEqual(detail.json().pins, [{ scope: 'source', body: passage, once: 1 }]);
    const injected = workspace.knowledgeContext!({ document: 'main.tex', projectId: 'paper' } as any, '@domain 原文 bearing');
    assert.match(injected, /Updated alias second/);
    detail = await post({ action: 'detail', doc, id: importedId });
    assert.deepEqual(detail.json().pins, []);
    const searched = await workspace.knowledgeSearch!({ id: 'task-1', projectId: 'paper', document: 'main.tex', mode: 'edit' } as any, { kind: 'domain', query: 'Updated bearing' });
    assert.ok((searched as any).passages.some((item: any) => /Updated alias second/.test(item.text)));
    const choices = await post({ action: 'zotero', doc });
    assert.equal(choices.statusCode, 200, choices.body);
    const noteChoice = choices.json().find((choice: any) => choice.format === 'notes');
    assert.ok(noteChoice);
    assert.match(noteChoice.details, /NativeKey/);
    const zoteroImported = await post({ action: 'import', doc, kind: 'style', kinds: ['style'], zotero: noteChoice.id });
    assert.equal(zoteroImported.statusCode, 200, zoteroImported.body);
    const zoteroId = zoteroImported.json().materials.find((item: any) => item.origin === 'Zotero').id;
    detail = await post({ action: 'detail', doc, id: zoteroId });
    assert.match(detail.json().source, /Friction torque matters/);
    assert.match(detail.json().source, /Reading note/);
    desktopAvailable = false;
    checked = await post({ action: 'check', doc });
    assert.ok(checked.json().changes.every((change: any) => change.connector !== 'zotero'), 'fallback alone does not change the note fingerprint');
    assert.equal(library.knowledgeItems().find(choice => choice.format === 'notes')?.id, noteChoice.id);
    zot.db.exec("UPDATE itemAnnotations SET text = 'Friction torque revised' WHERE itemID = 3");
    checked = await post({ action: 'check', doc });
    assert.equal(checked.statusCode, 200, checked.body);
    const zoteroChange = checked.json().changes.find((change: any) => change.connector === 'zotero');
    assert.equal(zoteroChange.status, 'updated');
    const zoteroSynced = await post({ action: 'sync', doc, kinds: ['style'], changes: [{ connector: 'zotero', externalId: zoteroChange.externalId, status: 'updated', title: zoteroChange.title }] });
    assert.equal(zoteroSynced.statusCode, 200, zoteroSynced.body);
    detail = await post({ action: 'detail', doc, id: zoteroId });
    assert.match(detail.json().source, /Friction torque revised/);
    library.setUseZotero(false);
    const beforeDisabled = localCalls;
    const zoteroOff = await post({ action: 'check', doc });
    assert.equal(localCalls, beforeDisabled);
    assert.ok(zoteroOff.json().problems.includes('zotero-unavailable'));
    assert.ok(zoteroOff.json().changes.every((change: any) => change.connector !== 'zotero'));
    library.setUseZotero(true);
    const pdfChoice = choices.json().find((choice: any) => choice.format === 'pdf');
    assert.ok(pdfChoice);
    const pdfImported = await post({ action: 'import', doc, kind: 'domain', kinds: ['domain'], zotero: pdfChoice.id });
    assert.equal(pdfImported.statusCode, 200, pdfImported.body);
    const pdfEntry = pdfImported.json().materials.find((item: any) => item.origin === 'Zotero' && item.kind === 'domain').id;
    fs.writeFileSync(path.join(zot.data, 'storage', 'ATT00001', 'paper.pdf'), await textPdf('Rolling Bearing Paper', 'Friction torque revised'));
    checked = await post({ action: 'check', doc });
    const pdfChange = checked.json().changes.find((change: any) => change.connector === 'zotero' && change.externalId.endsWith('/ATT00001'));
    assert.equal(pdfChange.status, 'updated');
    const pdfSynced = await post({ action: 'sync', doc, kinds: ['domain'], changes: [{ connector: 'zotero', externalId: pdfChange.externalId, status: 'updated', title: pdfChange.title }] });
    assert.equal(pdfSynced.statusCode, 200, pdfSynced.body);
    detail = await post({ action: 'detail', doc, id: pdfEntry });
    assert.match(detail.json().source, /Friction torque revised/);
    // A missing file with an existing attachment record is not a deletion.
    const offlinePdf = path.join(zot.data, 'storage', 'ATT00001', 'paper.pdf');
    fs.renameSync(offlinePdf, offlinePdf + '.offline');
    try {
      checked = await post({ action: 'check', doc });
      assert.ok(checked.json().problems.includes('zotero-unavailable'));
      assert.ok(!checked.json().changes.some((change: any) => change.externalId === pdfChange.externalId));
      const outdated = await post({ action: 'sync', doc, changes: [{ ...pdfChange, status: 'removed' }] });
      assert.equal(outdated.statusCode, 400);
    } finally { fs.renameSync(offlinePdf + '.offline', offlinePdf); }
    checked = await post({ action: 'check', doc });
    assert.deepEqual(checked.json().problems, []);
    assert.ok(!checked.json().changes.some((change: any) => change.externalId === pdfChange.externalId));
    zot.db.exec('INSERT INTO deletedItems VALUES (2)');
    checked = await post({ action: 'check', doc });
    assert.ok(checked.json().changes.some((change: any) => change.externalId === pdfChange.externalId && change.status === 'removed'));
    // A second vault can have the same folder name and relative path. Never
    // turn it into an update of the first vault, even from an older tab.
    const second = path.join(dir, 'other', 'Vault');
    fs.mkdirSync(path.join(second, 'notes'), { recursive: true });
    const secondPath = path.join(second, 'notes', 'a.md');
    fs.writeFileSync(secondPath, 'Private research');
    fs.writeFileSync(notePath, 'Changed while away');
    const obsChanges = async () => (await post({ action: 'check', doc })).json().changes.filter((c: any) => c.connector === 'obsidian');
    const apply = (changes: unknown[]) => post({ action: 'sync', doc, kinds: ['domain'], changes });
    const firstChanges = await obsChanges();
    assert.equal(firstChanges[0].status, 'updated');
    assert.equal((await post({ action: 'vault', doc, path: second })).statusCode, 200);
    assert.equal((await apply(firstChanges)).statusCode, 400);
    const additions = await obsChanges();
    assert.deepEqual(additions.map((c: any) => [c.status, c.externalId, c.entries]), [['added', 'notes/a.md', []]]);
    const added = await apply(additions);
    assert.equal(added.statusCode, 200, added.body);
    const secondId = added.json().materials.find((m: any) => m.title === 'notes/a.md' && m.id !== importedId).id;
    assert.notEqual(secondId, importedId);
    fs.writeFileSync(secondPath, 'Revised private research');
    const changes = await obsChanges();
    assert.deepEqual(changes[0].entries, [{ id: secondId, kind: 'domain' }]);
    assert.equal((await apply(changes)).statusCode, 200);
    assert.equal((await post({ action: 'detail', doc, id: secondId })).json().source, 'Revised private research');
    assert.match((await post({ action: 'detail', doc, id: importedId })).json().source, /Updated alias second/);
    assert.equal((await post({ action: 'vault', doc, path: vault })).statusCode, 200);
    assert.equal((await apply(changes)).statusCode, 400);
    assert.deepEqual(await obsChanges(), firstChanges);
    const upload = await post({ action: 'import', doc, kinds: ['domain'], vault: true, name: 'Vault/notes/a.md', data: Buffer.from('Unrelated upload').toString('base64') });
    assert.equal(upload.statusCode, 200, upload.body);
    assert.deepEqual(await obsChanges(), firstChanges);
    assert.match((await post({ action: 'detail', doc, id: importedId })).json().source, /Updated alias second/);
    fs.rmSync(notePath);
    checked = await post({ action: 'check', doc });
    const removed = checked.json().changes.find((change: any) => change.connector === 'obsidian');
    assert.equal(removed.status, 'removed');
    const missing = await apply([removed]);
    assert.equal(missing.statusCode, 200, missing.body);
    assert.equal(missing.json().materials.find((item: any) => item.id === importedId).missing, 1);
    assert.equal(missing.json().materials.find((item: any) => item.id === secondId).missing, 0);
    assert.equal(fs.readFileSync(secondPath, 'utf8'), 'Revised private research');
  } finally {
    await app.close();
    library.stop();
    store.close();
    zot.db.close();
    fs.rmSync(vault, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
