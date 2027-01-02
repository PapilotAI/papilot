import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { buildApp, gitQueue } from '../src/server/app.ts';
import { Manuscripts } from '../src/server/manuscript.ts';
import { PaperTools } from '../src/server/paper-tools.ts';
import { Store } from '../src/server/store.ts';
import { Workspace } from '../src/server/workspace.ts';
import type { Task } from '../src/shared.ts';
import { DatabaseSync } from 'node:sqlite';
import { defaults, estimateTokens, templates, type Shelf } from '../src/knowledge.ts';
import { Knowledge, hash, wants } from '../src/server/knowledge/shelf.ts';
import { texMarkdown, docxMarkdown } from '../src/server/knowledge/convert.ts';

test('paper-scoped retrieval, revocation, prompt versions and a mock learner',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'papilot-kn-'));
  const k=new Knowledge(dir);
  t.after(()=>{k.close();fs.rmSync(dir,{recursive:true,force:true});});
  const a=k.register('p','main.tex'),b=k.register('p','notes.md');
  const note='# 轴承\n滚动轴承 — rolling bearing. Example marker K91.';
  const id=k.add(a,'domain','notes.md',hash(note),note,'Obsidian');
  assert.equal(k.add(a,'domain','notes.md',hash(note),note,'Obsidian'),id);
  assert.equal(k.list(b).length,0);
  assert.throws(()=>k.detail(b,id));
  for(const q of ['你好','user@domain.org','润色：滚动轴承','修改图片','修复编译错误','加粗 Introduction'])assert.equal(k.context('p','main.tex',q),'');
  const question='@domain 轴承';
  assert.match(k.context('p','main.tex',question),/K91/);
  for (const alias of ['@领域知识库','@领域文献库']) {
    assert.equal(k.context('p','main.tex',alias+'：轴承'),k.context('p','main.tex',question));
    assert.ok(wants('domain','@style '+alias+' 轴承','manual'));
    assert.ok(!wants('domain',alias+' 轴承','off'));
    assert.ok(!wants('domain',alias+'外 轴承','manual'));
  }
  assert.equal(k.context('p','notes.md',question),'');
  k.grant(a,id,b,true);
  assert.match(k.context('p','notes.md',question),/K91/);
  k.edit(b,id,'轴承 PRIVATE');
  assert.doesNotMatch(k.context('p','main.tex',question),/PRIVATE/);
  assert.throws(()=>k.detach(a,id));
  k.grant(a,id,b,false);
  assert.equal(k.context('p','notes.md',question),'');
  assert.equal(k.context('other','main.tex',question),'');
  const style=k.add(a,'style','notes.md',hash(note),note,'Obsidian');
  await k.start(a,[style],'style','standard',async()=>({reply:'## Introduction\nPrefer concise sentences.',model:'mock',agent:'mock'}));
  assert.equal(k.jobs(a)[0].status,'done');
  assert.equal(k.context('p','main.tex','@style Introduction'),'');
  k.configure(a,{...defaults,style:'auto'});
  assert.equal(k.context('p','main.tex','润色 discussion'),'');
  assert(!wants('style','把 Introduction 加粗','auto'));
  const result=k.context('p','main.tex','润色 Introduction');
  assert.match(result,/concise/);
  assert(estimateTokens(result)<=500);
  for(const key of Object.keys(templates) as (keyof typeof templates)[]){
    k.savePrompt(a,key,'new rule',false,'');
    assert.equal(k.prompt(b,key).effective,templates[key]);
    k.savePrompt(a,key,'',false,'new rule');
    assert.equal(k.prompt(a,key,true).history[0],'new rule');
  }
  assert.equal(k.jobs(a).length,1);
  k.move('p','main.tex','renamed.tex');
  assert.equal(k.register('p','renamed.tex'),a);
  assert.equal(k.context('p','main.tex',question),'');
  assert.match(k.context('p','renamed.tex',question),/K91/);
  assert.match(texMarkdown('main.tex',new Map([['main.tex','\\input{intro}'],['intro.tex','\\section{Introduction}\n$x^2$']])),/## Introduction[\s\S]+\$x\^2\$/);
});
test('configurable request, task and library budgets cap injected knowledge', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-kn-budget-'));
  const k = new Knowledge(dir);
  t.after(() => { k.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const a = k.register('p', 'main.tex');
  const domainText = '# 轴承\n' + '滚动轴承 rolling bearing evidence. '.repeat(3);
  const styleText = '## General\n' + 'Prefer concise sentences. '.repeat(3);
  k.add(a, 'domain', 'domain.md', hash(domainText), domainText, 'Local');
  const style = k.add(a, 'style', 'style.md', hash(styleText), styleText, 'Local');
  k.edit(a, style, styleText);
  k.configure(a, { ...defaults, domain: 'manual', style: 'manual', budget: 1000, translateBudget: 170, taskBudget: 250, domainBudget: 150, styleBudget: 180 });
  const domain = k.context('p', 'main.tex', '@domain 轴承');
  assert.ok(domain && estimateTokens(domain) <= 150, String(estimateTokens(domain)));
  const styleOut = k.context('p', 'main.tex', '@style concise');
  assert.ok(styleOut && estimateTokens(styleOut) <= 180, String(estimateTokens(styleOut)));
  const both = k.context('p', 'main.tex', '@domain @style 轴承 concise');
  assert.ok(both && estimateTokens(both) <= 1000);
  const settings = k.settings(a)!;
  k.configure(a, { ...settings, style: 'auto', budget: 1000 });
  assert.ok(estimateTokens(k.context('p', 'main.tex', '润色 Introduction')) <= 170);
  assert.ok(estimateTokens(k.context('p', 'main.tex', '改写 Introduction')) <= 250);
  assert.throws(() => k.configure(a, { ...settings, translateBudget: 0 }));
  k.db.prepare('UPDATE docs SET settings=? WHERE doc=?').run(JSON.stringify({ domain: 'manual', style: 'off', budget: 900 }), a);
  assert.equal(k.settings(a)?.domainBudget, defaults.domainBudget);
});

function zip(files: Record<string, string>) {
  const locals: Buffer[] = [], centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const filename = Buffer.from(name), body = Buffer.from(text), local = Buffer.alloc(30), central = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(body.length, 22); local.writeUInt16LE(filename.length, 26);
    central.writeUInt32LE(0x02014b50); central.writeUInt16LE(0x314, 4); central.writeUInt16LE(20, 6); central.writeUInt32LE(body.length, 20); central.writeUInt32LE(body.length, 24); central.writeUInt16LE(filename.length, 28); central.writeUInt32LE((0o100644 << 16) >>> 0, 38); central.writeUInt32LE(offset, 42);
    locals.push(local, filename, body); centrals.push(central, filename);
    offset += local.length + filename.length + body.length;
  }
  const directory = Buffer.concat(centrals), end = Buffer.alloc(22), count = Object.keys(files).length;
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

test('read only the document body of an in-memory Word archive', async()=>{
  const bytes=zip({'word/document.xml':'<w:document><w:p><w:pStyle w:val="Heading1"/><w:r><w:t>研究方法</w:t></w:r></w:p><w:p><w:t>信号 &amp; 噪声</w:t></w:p></w:document>'});
  assert.equal(await docxMarkdown(bytes),'# 研究方法\n\n信号 & 噪声');
});

import { obsidianMarkdown, scanVault, vaultChanges, obsidianFingerprint } from '../src/server/knowledge/sources.ts';
import { htmlMarkdown, zoteroNotesMarkdown } from '../src/server/knowledge/convert.ts';

test('refreshing a source keeps its identity, shares, local edit and analysis, and marks analysis stale', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-kn-sources-'));
  const k = new Knowledge(dir);
  t.after(() => { k.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const a = k.register('p', 'main.tex'), b = k.register('p', 'other.tex');
  const v1 = '# Notes\nBearing V1 passage.';
  const id = k.add(a, 'domain', 'notes/bearing.md', hash(v1), v1, 'Obsidian', { connector: 'obsidian', externalId: 'notes/bearing.md', container: '/vault', fingerprint: obsidianFingerprint(v1) });
  k.grant(a, id, b, true);
  k.edit(b, id, 'Bearing private note for this paper.');
  await k.start(a, [id], 'domain', 'standard', async () => ({ reply: '## Analysis\nOld analysis Bearing.', model: 'mock', agent: 'mock' }));
  assert.equal(k.list(a).find(row => row.id === id)?.stale, 0);
  assert.deepEqual(k.sourcesOwned(a, 'obsidian').map(row => [row.externalId, row.kind, row.fingerprint]), [['notes/bearing.md', 'domain', obsidianFingerprint(v1)]]);
  const v2 = '# Notes\nBearing V2 passage.';
  k.refreshEntry(a, id, { title: 'notes/bearing.md', body: v2, hash: hash(v2), origin: 'Obsidian', fingerprint: obsidianFingerprint(v2) });
  assert.equal(k.detail(a, id).source, v2);
  assert.equal(k.detail(a, id).analysis, '## Analysis\nOld analysis Bearing.');
  assert.equal(k.detail(b, id).analysis, 'Bearing private note for this paper.');
  assert.equal(k.list(a).find(row => row.id === id)?.stale, 1);
  assert.equal(k.sourcesOwned(a, 'obsidian')[0].fingerprint, obsidianFingerprint(v2));
  assert.match(k.context('p', 'main.tex', '@domain 原文 bearing'), /Bearing V2/);
  assert.match(k.context('p', 'other.tex', '@domain bearing'), /private note/);
  k.markSourceMissing(id, true);
  assert.equal(k.list(a).find(row => row.id === id)?.missing, 1);
  await k.start(a, [id], 'domain', 'standard', async () => ({ reply: '## Analysis\nFresh Bearing.', model: 'mock', agent: 'mock' }), undefined, { relearn: true });
  assert.equal(k.list(a).find(row => row.id === id)?.stale, 0);
  k.detach(b, id);
  assert.equal(k.sourcesOwned(a, 'obsidian').length, 1);
  k.detach(a, id);
  assert.equal(k.sourcesOwned(a, 'obsidian').length, 0);
});

test('same-path notes in distinct Obsidian vaults do not inherit a share or an annotation', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-kn-vault-identity-'));
  const k = new Knowledge(dir);
  t.after(() => { k.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const owner = k.register('p', 'main.tex'), reader = k.register('p', 'other.tex');
  const add = (folder: string, text: string) => k.add(owner, 'domain', 'notes/a.md', hash(text), text, 'Obsidian', {
    connector: 'obsidian', externalId: 'notes/a.md', container: path.join(dir, folder, 'vault'), fingerprint: obsidianFingerprint(text),
  });
  const original = add('first', 'Shared evidence');
  k.grant(owner, original, reader, true);
  k.edit(reader, original, 'Reviewer note');
  const other = add('second', 'Private evidence');
  assert.notEqual(original, other);
  assert.equal(k.detail(reader, original).source, 'Shared evidence');
  assert.equal(k.detail(reader, original).analysis, 'Reviewer note');
  assert.throws(() => k.detail(reader, other));
  assert.equal(add('second', 'Revised private evidence'), other);
  assert.equal(k.detail(owner, other).source, 'Revised private evidence');
  assert.equal(k.detail(reader, original).source, 'Shared evidence');
  const duplicate = add('third', 'Shared evidence');
  assert.notEqual(duplicate, original);
  assert.equal(add('third', 'Independent revision'), duplicate);
  assert.equal(k.detail(reader, original).source, 'Shared evidence');
});

test('Obsidian vault scanning normalizes notes and reports added, updated and removed differences', () => {
  assert.equal(obsidianMarkdown('---\ntags: [x]\n---\n# Heading\n[[Other Note|alias]] and [[Target#Part]] ^block1'), '# Heading\nalias and Target · Part');
  assert.match(obsidianMarkdown('```\n[[Keep]]\n```\n[[Link]]'), /\[\[Keep\]\][\s\S]*Link/);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-vault-'));
  try {
    fs.mkdirSync(path.join(root, 'notes'), { recursive: true });
    fs.mkdirSync(path.join(root, '.obsidian'), { recursive: true });
    fs.writeFileSync(path.join(root, 'notes', 'a.md'), 'A');
    fs.writeFileSync(path.join(root, 'notes', 'b.md'), 'B');
    fs.writeFileSync(path.join(root, 'c.md'), 'C');
    fs.writeFileSync(path.join(root, 'empty.md'), '');
    fs.writeFileSync(path.join(root, 'frontmatter.md'), '---\ntags: [x]\n---\n');
    fs.writeFileSync(path.join(root, '.obsidian', 'skip.md'), 'hidden');
    fs.writeFileSync(path.join(root, 'notes', 'image.txt'), 'not markdown');
    const files = scanVault(root);
    assert.deepEqual(files.map(file => file.path), ['c.md', 'notes/a.md', 'notes/b.md']);
    assert.equal(obsidianMarkdown('---\ntags: [x]\n---\n'), '');
    assert.throws(() => scanVault(path.join(root, 'missing')), /The Obsidian vault folder is unavailable/);
    const tracked = [
      { entryId: '1', kind: 'domain', title: 'notes/a.md', externalId: 'notes/a.md', fingerprint: obsidianFingerprint('old'), missing: 0 },
      { entryId: '2', kind: 'domain', title: 'gone.md', externalId: 'gone.md', fingerprint: obsidianFingerprint('gone'), missing: 0 },
    ];
    const changes = vaultChanges(files, tracked);
    assert.deepEqual(changes.map(change => [change.connector, change.status, change.externalId]).sort(), [
      ['obsidian', 'added', 'c.md'], ['obsidian', 'added', 'notes/b.md'], ['obsidian', 'removed', 'gone.md'], ['obsidian', 'updated', 'notes/a.md'],
    ].sort());
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('pinned passages are injected first, stay scoped to the paper and respect disabled or changed sources', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-kn-pins-'));
  const k = new Knowledge(dir);
  try {
    const a = k.register('p', 'main.tex'), b = k.register('p', 'other.tex');
    const text = '# Terms\nRolling bearing unique-pinned-term definition.';
    const id = k.add(a, 'domain', 'terms.md', hash(text), text, 'Local');
    const passage = k.detail(a, id).passages.find(item => item.scope === 'source')!.body;
    k.setPin(a, id, 'source', passage, true);
    const injected = k.context('p', 'main.tex', '@domain unrelatedwords');
    assert.match(injected, /unique-pinned-term/);
    assert.equal(k.context('p', 'other.tex', '@domain unrelatedwords'), '');
    assert.throws(() => k.setPin(a, id, 'source', 'not a real passage', true));
    k.db.prepare('UPDATE access SET enabled=0 WHERE doc=? AND id=?').run(a, id);
    assert.equal(k.context('p', 'main.tex', '@domain unrelatedwords'), '');
    k.db.prepare('UPDATE access SET enabled=1 WHERE doc=? AND id=?').run(a, id);
    const changed = '# Terms\nRolling bearing replaced passage.';
    k.refreshEntry(a, id, { title: 'terms.md', body: changed, hash: hash(changed), origin: 'Local', fingerprint: null });
    assert.doesNotMatch(k.context('p', 'main.tex', '@domain unrelatedwords'), /unique-pinned-term/);
    k.setPin(a, id, 'source', passage, false);
  } finally { k.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('older pins tables gain the one-time column when opened', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-kn-pin-migrate-'));
  const raw = new DatabaseSync(path.join(dir, 'knowledge.sqlite'));
  raw.exec('CREATE TABLE pins(doc TEXT,entry TEXT,scope TEXT,body TEXT,created INTEGER,PRIMARY KEY(doc,entry,scope,body))');
  raw.close();
  const k = new Knowledge(dir);
  try {
    const columns = k.db.prepare('PRAGMA table_info(pins)').all() as { name: string }[];
    assert.ok(columns.some(column => column.name === 'once'));
  } finally { k.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('one-time pins are injected once and removed after successful injection', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-kn-once-'));
  const k = new Knowledge(dir);
  try {
    const a = k.register('p', 'main.tex');
    const text = '# Terms\nRolling bearing one-time-pinned-term.';
    const id = k.add(a, 'domain', 'terms.md', hash(text), text, 'Local');
    const passage = k.detail(a, id).passages.find(item => item.scope === 'source')!.body;
    k.setPin(a, id, 'source', passage, true, true);
    assert.deepEqual(k.detail(a, id).pins, [{ scope: 'source', body: passage, once: 1 }]);
    k.db.prepare('UPDATE access SET enabled=0 WHERE doc=? AND id=?').run(a, id);
    assert.equal(k.context('p', 'main.tex', '@domain unrelated'), '');
    assert.equal(k.detail(a, id).pins.length, 1);
    k.db.prepare('UPDATE access SET enabled=1 WHERE doc=? AND id=?').run(a, id);
    assert.match(k.context('p', 'main.tex', '@domain unrelated'), /one-time-pinned-term/);
    assert.deepEqual(k.detail(a, id).pins, []);
    assert.doesNotMatch(k.context('p', 'main.tex', '@domain unrelated'), /one-time-pinned-term/);
    // A one-time pin whose passage changed is discarded instead of lingering invisibly.
    k.setPin(a, id, 'source', passage, true, true);
    const changed = '# Terms\nRolling bearing replaced passage.';
    k.refreshEntry(a, id, { title: 'terms.md', body: changed, hash: hash(changed), origin: 'Local', fingerprint: null });
    assert.deepEqual(k.detail(a, id).pins, []);
    assert.equal((k.db.prepare('SELECT COUNT(*) AS count FROM pins WHERE doc=? AND once=1').get(a) as { count: number }).count, 0);
  } finally { k.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('reanalysis reuses cached chunks and only sends changed chunks unless explicitly relearned', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-kn-chunks-'));
  const k = new Knowledge(dir);
  t.after(() => { k.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const a = k.register('p', 'main.tex');
  const first = 'A'.repeat(6000), second = 'B'.repeat(6000);
  const body1 = first + second;
  const id = k.add(a, 'domain', 'long.md', hash(body1), body1, 'Local');
  let calls = 0;
  const learn = async (_prompt: string, chunk: string) => ({ reply: `reply-${++calls}-${chunk[0]}`, model: 'mock', agent: 'mock' });
  await k.start(a, [id], 'domain', 'deep', learn);
  assert.equal(calls, 2);
  assert.match(k.detail(a, id).analysis, /reply-1-A[\s\S]*reply-2-B/);
  const body2 = first + 'C'.repeat(6000);
  k.refreshEntry(a, id, { title: 'long.md', body: body2, hash: hash(body2), origin: 'Local', fingerprint: null });
  const prompt = k.prompt(a, 'domain-learn').effective;
  const estimate = k.estimate(a, [id], 'domain', 'deep', prompt);
  assert.deepEqual({ calls: estimate.calls, cached: estimate.cached }, { calls: 1, cached: 1 });
  await k.start(a, [id], 'domain', 'deep', learn);
  assert.equal(calls, 3);
  assert.match(k.detail(a, id).analysis, /reply-1-A[\s\S]*reply-3-C/);
  await k.start(a, [id], 'domain', 'deep', learn, undefined, { relearn: true });
  assert.equal(calls, 5);
  assert.equal(k.estimate(a, [id], 'domain', 'deep', prompt).calls, 0);
  assert.equal(k.estimate(a, [id], 'domain', 'deep', prompt, true).calls, 2);
  const shortText = 'A short note about bearings.';
  const shortId = k.add(a, 'domain', 'short.md', hash(shortText), shortText, 'Local');
  let shortCalls = 0;
  const shortLearn = async () => ({ reply: `short-${++shortCalls}`, model: 'mock', agent: 'mock' });
  await k.start(a, [shortId], 'domain', 'standard', shortLearn);
  assert.equal(shortCalls, 1);
  assert.equal(k.estimate(a, [shortId], 'domain', 'deep', prompt).calls, 1);
  await k.start(a, [shortId], 'domain', 'deep', shortLearn);
  assert.equal(shortCalls, 2);
});

test('source identity stays with its paper and duplicate content keeps a distinct entry per source', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-kn-duplicates-'));
  const k = new Knowledge(dir);
  try {
    const a = k.register('p', 'main.tex'), b = k.register('p', 'other.tex');
    const shared = '# Shared\nsame content';
    const local = k.add(a, 'domain', 'local.md', hash(shared), shared, 'Local');
    k.grant(a, local, b, true);
    const other = k.add(b, 'domain', 'notes/shared.md', hash(shared), shared, 'Obsidian', { connector: 'obsidian', externalId: 'notes/shared.md', container: '/vault', fingerprint: 'f' });
    assert.notEqual(other, local);
    assert.equal(k.sourcesOwned(a, 'obsidian').length, 0);
    assert.deepEqual(k.sourcesOwned(b, 'obsidian').map(row => [row.entryId, row.externalId]), [[other, 'notes/shared.md']]);
    const duplicate = '# Duplicate\nidentical';
    const first = k.add(a, 'domain', 'a.md', hash(duplicate), duplicate, 'Obsidian', { connector: 'obsidian', externalId: 'a.md', fingerprint: 'fa' });
    const second = k.add(a, 'domain', 'b.md', hash(duplicate), duplicate, 'Obsidian', { connector: 'obsidian', externalId: 'b.md', fingerprint: 'fb' });
    assert.notEqual(first, second);
    assert.deepEqual(k.sourcesOwned(a, 'obsidian').map(row => row.externalId).sort(), ['a.md', 'b.md']);
    const changed = '# Duplicate\nchanged';
    k.refreshEntry(a, second, { title: 'b.md', body: changed, hash: hash(changed), origin: 'Obsidian', fingerprint: 'fb2' });
    assert.equal(k.detail(a, first).source, duplicate);
    assert.equal(k.detail(a, second).source, changed);
  } finally { k.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('refreshing a source is refused while its analysis job is paused', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-kn-paused-'));
  const k = new Knowledge(dir);
  try {
    const a = k.register('p', 'main.tex');
    const body = 'A'.repeat(6000) + 'B'.repeat(6000);
    const id = k.add(a, 'domain', 'long.md', hash(body), body, 'Local', { connector: 'local', externalId: 'long.md', fingerprint: 'f1' });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const learn = async (_prompt: string, chunk: string) => {
      if (chunk[0] === 'A') return { reply: 'A', model: 'mock', agent: 'mock' };
      await gate;
      return { reply: 'B', model: 'mock', agent: 'mock' };
    };
    const running = k.start(a, [id], 'domain', 'deep', learn);
    for (let tries = 0; tries < 100 && k.jobs(a)[0]?.done !== 1; tries++) await new Promise(resolve => setTimeout(resolve, 5));
    const job = k.jobs(a)[0];
    assert.equal(job.done, 1);
    k.control(a, job.id, 'paused');
    release();
    await running;
    const changed = 'C'.repeat(12000);
    assert.throws(() => k.refreshEntry(a, id, { title: 'long.md', body: changed, hash: hash(changed), origin: 'Local', fingerprint: 'f2' }), /Finish or cancel the analysis job/);
    k.control(a, job.id, 'cancelled');
    k.refreshEntry(a, id, { title: 'long.md', body: changed, hash: hash(changed), origin: 'Local', fingerprint: 'f2' });
    assert.equal(k.detail(a, id).source, changed);
  } finally { k.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the agent on-demand knowledge search returns passages only when its library is enabled', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-kn-agent-'));
  const k = new Knowledge(dir);
  t.after(() => { k.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const a = k.register('p', 'main.tex');
  const body = '# Bearing\nRolling bearing terminology and fatigue life.';
  const id = k.add(a, 'domain', 'bearing.md', hash(body), body, 'Local');
  await k.start(a, [id], 'domain', 'standard', async () => ({ reply: '## Terminology\nBearing contact fatigue.', model: 'mock', agent: 'mock' }));
  const found = k.agentSearch('p', 'main.tex', 'domain', 'bearing fatigue');
  assert.ok(found.passages.length >= 1);
  assert.ok(found.passages.every(item => /bearing|fatigue/i.test(item.text)));
  assert.equal(k.agentSearch('p', 'main.tex', 'domain', 'bearing', 'notes title').passages.length, 0);
  assert.ok(k.agentSearch('p', 'main.tex', 'domain', 'bearing', 'bearing.md').passages.length >= 1);
  k.configure(a, { ...defaults, domain: 'off' });
  assert.throws(() => k.agentSearch('p', 'main.tex', 'domain', 'bearing'), /Domain knowledge is off/);
  const tools = new PaperTools({} as any, {} as any, () => false, undefined, undefined, { search: async (_task, args) => ({ found: args }) });
  const result = await tools.call({ mode: 'edit' } as any, 'knowledge_search', { kind: 'domain', query: 'bearing' }, () => true) as { found: any };
  assert.deepEqual(result.found, { kind: 'domain', query: 'bearing', limit: 6 });
  await assert.rejects(tools.call({ mode: 'edit' } as any, 'knowledge_search', { kind: 'other', query: 'x' }, () => true), /Choose domain or style/);
});

test('Zotero notes become safe Markdown and Obsidian frontmatter, links and block ids are cleaned', () => {
  const note = htmlMarkdown('<h2>Read later</h2><p>Use <strong>care</strong> &amp; <em>proof</em>.</p><ul><li>One</li><li>Two</li></ul><script>alert(1)</script>');
  assert.match(note, /## Read later/);
  assert.match(note, /\*\*care\*\*/);
  assert.match(note, /- One/);
  assert.doesNotMatch(note, /alert/);
  const markdown = zoteroNotesMarkdown('A Paper', [
    { key: 'A1', type: 'highlight', text: 'Important quote', comment: 'My note', page: '3', color: 'yellow' },
  ], [{ key: 'N1', title: 'Chapter one', html: '<p>Full note body</p>' }]);
  assert.match(markdown, /^# A Paper/);
  assert.match(markdown, /- \(p\. 3\) Important quote/);
  assert.match(markdown, /Comment: My note/);
  assert.match(markdown, /### Chapter one[\s\S]*Full note body/);
});

test('local imports, permissions and retrieval follow the selected root document', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-knowledge-api-'));
  const root = path.join(dir, 'project');
  fs.mkdirSync(root);
  execFileSync('git', ['init', '-q'], { cwd: root });
  const source = '\\documentclass{article}\n\\begin{document}Text.\\end{document}\n';
  for (const name of ['article.tex', 'letter.tex']) fs.writeFileSync(path.join(root, name), source);
  const store = new Store(path.join(dir, 'state.sqlite'));
  store.saveProject({ id: 'paper', path: root, name: 'Paper', createdAt: 1 });
  const manuscripts = new Manuscripts();
  let active = 'article.tex';
  manuscripts.document = async () => active;
  class InertAgent extends EventEmitter {
    ready = false;
    async request() { return {}; }
    start = async () => {};
    respond() {}
    reject() {}
    close() {}
  }
  const review = { url: 'http://unused', token: '', get: async () => ({} as never), post: async () => ({} as never) };
  const workspace = new Workspace(store, new InertAgent() as never, async () => review);
  const app = await buildApp({
    listener: { kind: 'local', port: 7274, publicOrigin: '', owner: '' },
    store, workspace, manuscripts, csrf: 'csrf', serialGit: gitQueue(), dist: null,
    version: 'test', connectReview: async () => review,
  });
  t.after(async () => {
    await app.close();
    await manuscripts.stop();
    workspace.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const headers = { host: '127.0.0.1:7274', origin: 'http://127.0.0.1:7274', 'x-papilot-token': 'csrf' };
  const post = async (action: string, args: Record<string, unknown> = {}, expected = 200) => {
    const res = await app.inject({
      method: 'POST', url: '/api/projects/paper/knowledge', headers, payload: { action, ...args },
    });
    assert.equal(res.statusCode, expected, res.body);
    return res.json();
  };
  const first = await post('open');
  const doc = first.doc;
  assert.equal(first.main, active);
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage([300, 240]).drawText('Reading marker P39', { font, size: 12, x: 20, y: 180 });
  const word = zip({ 'word/document.xml': '<w:document><w:p><w:r><w:t>Word marker W72</w:t></w:r></w:p></w:document>' });
  const samples: [string, string | Uint8Array, string][] = [
    ['read.pdf', await pdf.save(), 'P39'],
    ['root.tex', '\\documentclass{article}\n\\begin{document}\n\\input{chapter}\n\\end{document}', 'C13'],
    ['report.docx', word, 'W72'],
    ['术语.md', '# Terms\nRolling bearing K91', 'K91'],
    ['notes.txt', 'Draft marker T18', 'T18'],
    ['references.bib', '@article{B45, title={Measurements}}', 'B45'],
  ];
  const ids = new Map<string, string>();
  for (const [name, bytes, marker] of samples) {
    const data = (typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : Buffer.from(bytes)).toString('base64');
    const includes = name.endsWith('.tex') ? [{ path: 'chapter.tex', body: 'Chapter marker C13' }] : [];
    const kinds = name.endsWith('.md') ? ['domain', 'style'] : ['domain'];
    const result: Shelf = await post('import', { doc, name, data, includes, kinds });
    const item = result.materials.find(row => row.kind === 'domain' && row.title === name);
    assert.ok(item);
    ids.set(name, item.id);
    const detail = await post('detail', { doc, id: item.id });
    assert.ok(detail.source.includes(marker), detail.source);
    const hits = await post('search', { doc, query: marker, kind: 'domain' });
    assert.equal(hits[0].id, item.id);
  }
  const imported: Shelf = await post('refresh', { doc });
  assert.equal(imported.materials.length, 7);
  assert.deepEqual(imported.materials.filter(item => item.kind === 'style').map(item => item.title), ['术语.md']);
  const id = ids.get('术语.md')!;
  const original = await post('detail', { doc, id });
  const passage = original.passages[0];
  await post('pin', { doc, id, ...passage, on: true, once: true });
  assert.equal((await post('detail', { doc, id })).pins[0].once, 1);
  const task = { projectId: 'paper', document: active } as Task;
  assert.match(workspace.knowledgeContext!(task, '@domain bearing'), /K91/);
  assert.equal((await post('detail', { doc, id })).pins.length, 0);
  const search = () => workspace.knowledgeSearch!(task, { kind: 'domain', query: 'bearing', source: id });
  assert.match(JSON.stringify(await search()), /K91/);
  await post('toggle', { doc, ids: [id], enabled: false });
  assert.doesNotMatch(JSON.stringify(await search()), /K91/);
  await post('toggle', { doc, ids: [id], enabled: true });
  active = 'letter.tex';
  const second = await post('open');
  assert.notEqual(second.doc, doc);
  assert.deepEqual(second.materials, []);
  await post('refresh', { doc }, 400);
  active = 'article.tex';
  await post('share', { doc, ids: [id], target: second.doc, allow: true });
  active = 'letter.tex';
  const shared = await post('detail', { doc: second.doc, id });
  assert.equal(shared.source, original.source);
  await post('edit', { doc: second.doc, id, expected: shared.analysis, value: 'A private note' });
  assert.equal((await post('detail', { doc: second.doc, id })).analysis, 'A private note');
  active = 'article.tex';
  assert.equal((await post('detail', { doc, id })).analysis, original.analysis);
  await post('share', { doc, ids: [id], target: second.doc, allow: false });
  active = 'letter.tex';
  assert.deepEqual((await post('open')).materials, []);
  for (const name of ['article.tex', 'letter.tex']) assert.equal(fs.readFileSync(path.join(root, name), 'utf8'), source);
});
