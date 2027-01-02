import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/server/store.ts';
import { Workspace } from '../src/server/workspace.ts';
import { Manuscripts } from '../src/server/manuscript.ts';
import { buildApp, gitQueue } from '../src/server/app.ts';
import { cacheState, clearProjectCache, clearRecoveryDraft, clearRecoveryDrafts, clearSystemCache, readCacheSettings, readRecoveryDraft, resolveCacheDirectory, saveCacheSettings, saveRecoveryDraft, validateCacheSettings } from '../src/server/cache-settings.ts';

const headers = { host: '127.0.0.1:7274', origin: 'http://127.0.0.1:7274', 'x-papilot-token': 'csrf' };
class Agent extends EventEmitter {
  ready = false;
  async request() { return {}; }
  start = async () => {}; respond() {} reject() {} close() {}
}

async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-cache-test-'));
  const cacheDir = path.join(dir, 'cache');
  const store = new Store(path.join(dir, 'state.sqlite'));
  store.saveProject({ id: 'paper', path: dir, name: 'Paper', createdAt: 1 });
  const review = { url: 'http://unused', token: '', get: async () => ({}) as any, post: async () => ({}) as any };
  const workspace = new Workspace(store, new Agent(), async () => review);
  const manuscripts = new Manuscripts();
  const app = await buildApp({ listener: { kind: 'local', port: 7274, publicOrigin: '', owner: '' }, store, workspace, manuscripts, csrf: 'csrf', serialGit: gitQueue(), dist: null, version: 'test', connectReview: async () => review });
  return { dir, cacheDir, store, manuscripts, app, async close() { await app.close(); workspace.close(); store.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } };
}

test('cache settings follow AutoRecover defaults and validate before saving', async () => {
  const f = await fixture();
  try {
    const defaults = readCacheSettings(f.store);
    assert.deepEqual(defaults, { enabled: true, intervalMinutes: 10, directory: '', keepOnClose: true });
    assert.equal(resolveCacheDirectory(defaults), cacheState(f.store).defaultDirectory);
    assert.throws(() => validateCacheSettings({ enabled: true, intervalMinutes: 0, directory: '', keepOnClose: true }), /whole number/);
    assert.throws(() => validateCacheSettings({ enabled: true, intervalMinutes: 121, directory: '', keepOnClose: true }), /whole number/);
    assert.throws(() => validateCacheSettings({ enabled: true, intervalMinutes: 5, directory: 1, keepOnClose: true }), /cache folder/);

    const saved = saveCacheSettings(f.store, { enabled: false, intervalMinutes: 25, directory: f.cacheDir, keepOnClose: false });
    assert.equal(saved.enabled, false);
    assert.equal(saved.intervalMinutes, 25);
    assert.equal(saved.keepOnClose, false);
    assert.equal(saved.directory, path.normalize(f.cacheDir));
    assert.equal(saved.resolvedDirectory, path.normalize(f.cacheDir));
    assert.ok(fs.statSync(f.cacheDir).isDirectory(), 'Saving the setting prepares the cache folder');
    assert.deepEqual(readCacheSettings(f.store), { enabled: false, intervalMinutes: 25, directory: path.normalize(f.cacheDir), keepOnClose: false });
  } finally { await f.close(); }
});

test('cache API stores settings and returns usable state', async () => {
  const f = await fixture();
  try {
    const initial = await f.app.inject({ url: '/api/cache-settings', headers });
    assert.equal(initial.statusCode, 200);
    assert.equal(initial.json().enabled, true);
    assert.equal(initial.json().intervalMinutes, 10);
    assert.equal(initial.json().draftCount, 0);

    const invalid = await f.app.inject({ method: 'POST', url: '/api/cache-settings', headers, payload: { enabled: true, intervalMinutes: 'soon', directory: '', keepOnClose: true } });
    assert.equal(invalid.statusCode, 400);
    assert.match(invalid.json().error, /whole number/);

    const file = path.join(f.dir, 'not-a-folder');
    fs.writeFileSync(file, 'x');
    const unusable = await f.app.inject({ method: 'POST', url: '/api/cache-settings', headers, payload: { enabled: true, intervalMinutes: 5, directory: file, keepOnClose: true } });
    assert.equal(unusable.statusCode, 400);
    assert.match(unusable.json().error, /cache folder/);
    assert.equal(initial.json().directory, '', 'Rejected requests do not change settings');

    const saved = await f.app.inject({ method: 'POST', url: '/api/cache-settings', headers, payload: { enabled: true, intervalMinutes: 5, directory: f.cacheDir, keepOnClose: true } });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.json().intervalMinutes, 5);
    assert.equal(saved.json().resolvedDirectory, path.normalize(f.cacheDir));
  } finally { await f.close(); }
});

test('recovery drafts are cached per project and cleared independently', async () => {
  const f = await fixture();
  try {
    saveCacheSettings(f.store, { enabled: true, intervalMinutes: 5, directory: f.cacheDir, keepOnClose: true });
    const revision = 'a'.repeat(64);
    const draft = saveRecoveryDraft(f.store, 'paper', { document: 'main.tex', files: [{ file: 'main.tex', text: '\\section{Draft}\n', revision }] });
    assert.ok(draft && draft.savedAt > 0);
    assert.deepEqual(readRecoveryDraft(f.store, 'paper')?.files, [{ file: 'main.tex', text: '\\section{Draft}\n', revision }]);
    assert.equal(cacheState(f.store).draftCount, 1);
    assert.ok(cacheState(f.store).draftSize > 0);

    // Files in the chosen folder that do not belong to Papilot are never counted or cleared.
    const other = path.join(f.cacheDir, 'notes.txt');
    fs.writeFileSync(other, 'keep');
    const route = '/api/projects/paper/manuscript/recovery';
    const read = await f.app.inject({ url: route, headers });
    assert.equal(read.statusCode, 200);
    assert.equal(read.json().draft.files[0].text, '\\section{Draft}\n');

    const invalid = await f.app.inject({ method: 'POST', url: route, headers, payload: { document: 'main.tex', files: [{ file: 'main.tex', text: 'x', revision: 'bad' }] } });
    assert.equal(invalid.statusCode, 400);

    const saved = await f.app.inject({ method: 'POST', url: route, headers, payload: { document: 'main.tex', files: [{ file: 'main.tex', text: '\\section{Updated}\n', revision }] } });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.ok(saved.json().savedAt > 0);

    const cleared = await f.app.inject({ method: 'POST', url: `${route}/clear`, headers, payload: {} });
    assert.equal(cleared.statusCode, 200);
    assert.equal((await f.app.inject({ url: route, headers })).json().draft, null);
    assert.equal(fs.readFileSync(other, 'utf8'), 'keep');

    saveRecoveryDraft(f.store, 'paper', { document: 'main.tex', files: [{ file: 'main.tex', text: 'draft', revision }] });
    saveRecoveryDraft(f.store, 'other', { document: 'main.tex', files: [{ file: 'main.tex', text: 'other', revision }] });
    assert.equal(cacheState(f.store).draftCount, 2);
    const all = await f.app.inject({ method: 'POST', url: '/api/cache-settings/clear', headers, payload: {} });
    assert.equal(all.statusCode, 200);
    assert.equal(all.json().draftCount, 0);
    assert.equal(fs.readFileSync(other, 'utf8'), 'keep');

    // Direct helpers keep the empty-draft behavior aligned with the route.
    assert.equal(saveRecoveryDraft(f.store, 'paper', { document: 'main.tex', files: [] }), null);
    clearRecoveryDraft(f.store, 'paper');
    clearRecoveryDrafts(f.store);
  } finally { await f.close(); }
});

function oldTime() { return new Date(Date.now() - 10 * 60_000); }
function writeAged(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  const time = oldTime();
  fs.utimesSync(file, time, time);
}
function ageFolder(folder: string) {
  const time = oldTime();
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) ageFolder(full);
    else fs.utimesSync(full, time, time);
  }
  fs.utimesSync(folder, time, time);
}

test('cache cleanup preserves older drafts in custom locations, including abandoned folders', async () => {
  const f = await fixture();
  try {
    const data = path.join(f.dir, 'data'), project = path.join(f.dir, 'project-cache');
    const containers = [path.join(data, 'cache'), path.join(data, 'library', 'text'), path.join(project, 'builds'), path.join(project, 'renders')];
    const saved = [];
    for (const container of containers) {
      const directory = path.join(container, 'old-job', '草稿');
      saveCacheSettings(f.store, { enabled: true, intervalMinutes: 5, keepOnClose: true, directory });
      saveRecoveryDraft(f.store, 'paper', { document: 'main.tex', files: [{ file: 'main.tex', text: 'unsaved', revision: 'a'.repeat(64) }] });
      const file = path.join(directory, 'papilot-recovery-paper.json');
      saved.push({ file, content: fs.readFileSync(file) });
      writeAged(path.join(container, 'unrelated', 'main.pdf'), 'old build');
      ageFolder(container);
    }
    clearSystemCache(data);
    clearProjectCache(project, []);
    for (const { file, content } of saved) assert.deepEqual(fs.readFileSync(file), content);
    for (const container of containers) assert.equal(fs.existsSync(path.join(container, 'unrelated')), false);
    clearRecoveryDrafts(f.store);
    assert.equal(fs.existsSync(saved.at(-1)!.file), false);
    assert.ok(fs.existsSync(saved[0].file));
  } finally { await f.close(); }
});

test('clearing project cache keeps current reading build, sources and state', async () => {
  const f = await fixture();
  try {
    execFileSync('git', ['init', '-q'], { cwd: f.dir });
    const cacheRoot = path.join(f.dir, '.git', 'papilot', 'cache');
    const activeKey = 'a'.repeat(32), oldKey = 'b'.repeat(32), renderKey = 'c'.repeat(32);
    const active = path.join(cacheRoot, 'builds', activeKey), old = path.join(cacheRoot, 'builds', oldKey), render = path.join(cacheRoot, 'renders', renderKey);
    const activePdf = path.join(active, 'main.pdf');
    fs.mkdirSync(active, { recursive: true });
    fs.copyFileSync(path.resolve('tests/fixtures/outline.pdf'), activePdf);
    writeAged(path.join(old, 'main.pdf'), '%PDF old');
    writeAged(path.join(old, 'result.json'), '{}');
    writeAged(path.join(render, 'round.json'), '{}');
    ageFolder(active); ageFolder(old); ageFolder(render);
    const source = path.join(f.dir, 'main.tex'); fs.writeFileSync(source, '\section{Do not touch}\n');
    const persistent = path.join(f.dir, '.git', 'papilot', 'state.sqlite3'); fs.writeFileSync(persistent, 'state');

    await f.manuscripts.seedPreview('paper', f.dir, 'tree', activePdf);
    assert.ok(f.manuscripts.protectedCachePaths('paper').includes(activePdf));
    const result = clearProjectCache(cacheRoot, f.manuscripts.protectedCachePaths('paper'));
    assert.equal(result.freedBytes > 0, true);
    assert.equal(fs.existsSync(activePdf), true, 'the PDF being read stays available');
    assert.equal(fs.existsSync(old), false, 'old builds are removed');
    assert.equal(fs.existsSync(render), false, 'old review renders are removed');
    assert.equal(fs.readFileSync(source, 'utf8'), '\section{Do not touch}\n', 'source is not modified');
    assert.equal(fs.readFileSync(persistent, 'utf8'), 'state', 'tasks and project state stay intact');

    writeAged(path.join(cacheRoot, 'builds', oldKey, 'main.pdf'), '%PDF old again');
    ageFolder(path.join(cacheRoot, 'builds', oldKey));
    const response = await f.app.inject({ method: 'POST', url: '/api/projects/paper/cache/clear', headers, payload: {} });
    assert.equal(response.statusCode, 200, response.body);
    assert.ok(response.json().freedBytes > 0);
    assert.equal(fs.existsSync(activePdf), true);
    assert.equal(fs.existsSync(path.join(cacheRoot, 'builds', oldKey)), false);
    assert.equal(fs.readFileSync(source, 'utf8'), '\section{Do not touch}\n');

    writeAged(path.join(cacheRoot, 'builds', 'recent'.repeat(5).slice(0, 32), 'main.pdf'), '%PDF recent');
    const recent = path.join(cacheRoot, 'builds', 'recent'.repeat(5).slice(0, 32));
    const recentNow = new Date(); fs.utimesSync(recent, recentNow, recentNow);
    clearProjectCache(cacheRoot, []);
    assert.equal(fs.existsSync(recent), true, 'a recently written cache entry is left for active work');
  } finally { await f.close(); }
});

test('clearing system cache removes derived caches and keeps library PDFs and AutoRecover drafts', async () => {
  const f = await fixture();
  try {
    const data = path.join(f.dir, 'data');
    const oldBuild = path.join(data, 'cache', 'builds', 'abc', 'main.pdf');
    const oldPreview = path.join(data, 'cache', 'renders', 'abc', 'round.json');
    const draft = path.join(data, 'cache', 'auto-recovery', 'papilot-recovery-paper.json');
    const text = path.join(data, 'library', 'text', 'abc.json');
    const pdf = path.join(data, 'library', 'files', 'abc.pdf');
    writeAged(oldBuild, '%PDF'); writeAged(oldPreview, '{}'); writeAged(draft, '{"keep":true}'); writeAged(text, '{}'); writeAged(pdf, '%PDF library');
    ageFolder(path.join(data, 'cache', 'builds')); ageFolder(path.join(data, 'cache', 'renders')); ageFolder(path.join(data, 'cache', 'auto-recovery')); ageFolder(path.join(data, 'library', 'text'));
    const result = clearSystemCache(data);
    assert.ok(result.freedBytes > 0);
    assert.equal(fs.existsSync(path.join(data, 'cache', 'builds')), false);
    assert.equal(fs.existsSync(path.join(data, 'cache', 'renders')), false);
    assert.equal(fs.readFileSync(draft, 'utf8'), '{"keep":true}', 'AutoRecover drafts are kept');
    assert.equal(fs.existsSync(text), false, 'derived library text is cleared');
    assert.equal(fs.readFileSync(pdf, 'utf8'), '%PDF library', 'library PDFs are kept');
  } finally { await f.close(); }
});
