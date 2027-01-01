import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

// Papilot's data stays out of the author's own folder.
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-watch-data-'));
process.env.PAPILOT_DATA = DATA;
// Keep the watched configuration files independent of the machine running the tests.
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = path.join(DATA, 'gitconfig');
test.after(() => fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
const { PaperWatch, unwatchable } = await import('../src/server/paper-watch.ts');
const { Manuscripts, ignoredPaths, pdfWords } = await import('../src/server/manuscript.ts');

function repository() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-watch-')));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
  git('init', '-q', '-b', 'main');
  for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@localhost'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git('config', key, value);
  fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\\begin{document}One.\\end{document}\n');
  fs.writeFileSync(path.join(root, '.gitignore'), '*.aux\nbuild/\n');
  git('add', '.'); git('commit', '-qm', 'Initial');
  return { root, git, write: (name: string, text: string) => fs.writeFileSync(path.join(root, name), text), close: () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) };
}

// Waits until the condition holds, or fails after the timeout.
async function until(condition: () => boolean, timeout = 5000) {
  const end = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() > end) throw new Error('Timed out waiting.');
    await sleep(20);
  }
}

// fs.watch can report the writes that set a fixture up a moment later;
// a watcher starts once they are reported, or after a quiet second.
async function settle() { await sleep(process.platform === 'darwin' ? 600 : 150); }

test('an external write is checked once, after the debounce, and pushed once', async () => {
  const repo = repository(), checks: { root: string; git: boolean; at: number }[] = [];
  await settle();
  const watch = new PaperWatch({ check: async (root, git) => { checks.push({ root, git, at: Date.now() }); return String(checks.length); }, debounceMs: 200, intervalMs: 5000 });
  const changes: string[] = [];
  watch.on('change', id => changes.push(id));
  try {
    watch.lease('paper', repo.root);
    assert.equal(watch.size, 1);
    const written = Date.now();
    repo.write('main.tex', 'Two.\n');
    await until(() => changes.length === 1);
    assert.ok(checks[0].at - written >= 190, 'the burst is gathered before the snapshot');
    assert.ok(checks[0].at - written < 1500, 'the change is seen within about a second');
    assert.deepEqual(checks.map(check => [check.root, check.git]), [[repo.root, false]]);
    assert.deepEqual(changes, ['paper']);
    assert.equal(typeof watch.revisions().paper, 'number');
    await sleep(600);
    assert.equal(checks.length, 1, 'one write is one snapshot');
  } finally { watch.close(); repo.close(); }
});

test('a burst of writes is one snapshot, and further writes wait for the interval', async () => {
  const repo = repository(), checks: number[] = [];
  await settle();
  const watch = new PaperWatch({ check: async () => { checks.push(Date.now()); return String(checks.length); }, debounceMs: 200, intervalMs: 1200 });
  try {
    watch.lease('paper', repo.root);
    for (let i = 0; i < 20; i++) { repo.write(`section-${i % 4}.tex`, `Edit ${i}.\n`); await sleep(5); }
    await until(() => checks.length === 1);
    await sleep(400);
    assert.equal(checks.length, 1, 'the burst is one snapshot');
    // A write soon after a snapshot waits until the interval since it passed.
    repo.write('main.tex', 'Later.\n');
    await until(() => checks.length === 2);
    assert.ok(checks[1] - checks[0] >= 1150, `snapshots ${checks[1] - checks[0]} ms apart`);
  } finally { watch.close(); repo.close(); }
});

test('Git objects, Papilot state in .git and ignored output do not wake the watcher', async () => {
  const repo = repository(), checks: boolean[] = [];
  const ignored: string[] = [];
  await settle();
  const watch = new PaperWatch({ check: async (_root, git) => { checks.push(git); return 'unchanged'; }, ignored: async root => { ignored.push(root); return ignoredPaths(root); }, debounceMs: 100, intervalMs: 200 });
  try {
    watch.lease('paper', repo.root);
    // The first check tells the views what the folder shows.
    repo.write('main.tex', 'Two.\n');
    await until(() => checks.length === 1);
    checks.length = 0;
    await sleep(300);
    fs.mkdirSync(path.join(repo.root, '.git/papilot/cache/builds/one'), { recursive: true });
    fs.writeFileSync(path.join(repo.root, '.git/papilot/cache/builds/one/main.pdf'), 'pdf');
    repo.git('hash-object', '-w', '--stdin');
    await sleep(500);
    assert.deepEqual(checks, [], 'writes inside .git that Git state does not show are ignored');
    // The first write to an ignored file costs one snapshot, which changes
    // nothing; Papilot then learns which files Git ignores.
    const revision = watch.revisions().paper;
    repo.write('main.aux', 'aux 1');
    await until(() => checks.length === 1 && ignored.length === 1);
    assert.equal(watch.revisions().paper, revision, 'a snapshot that shows nothing new is not pushed');
    await sleep(300);
    repo.write('main.aux', 'aux 2');
    await sleep(500);
    assert.equal(checks.length, 1, 'later writes to ignored files take no snapshot');
    // An ignored folder made later is learned the same way.
    fs.mkdirSync(path.join(repo.root, 'build'), { recursive: true });
    repo.write('build/out.log', 'log');
    fs.mkdirSync(path.join(repo.root, 'chapters'));
    repo.write('chapters/old.aux', 'aux');
    await until(() => checks.length === 2 && ignored.length === 2);
    await sleep(300);
    repo.write('build/out.log', 'log 2');
    repo.write('build/other.log', 'log');
    await sleep(500);
    assert.equal(checks.length, 2);
    // A folder with only ignored files still accepts new source files.
    repo.write('chapters/intro.tex', 'Introduction.');
    await until(() => checks.length === 3);
    assert.equal(checks[2], false);
    // Git's own state is still seen.
    repo.git('commit', '-q', '--allow-empty', '-m', 'Empty');
    await until(() => checks.length === 4);
    assert.equal(checks[3], true);
  } finally { watch.close(); repo.close(); }
});

test('folders containing only ignored files still admit new manuscript sources', async () => {
  const repo = repository();
  try {
    repo.git('config', 'core.excludesFile', '.git/info/exclude');
    repo.write('.gitignore', '*.aux\nbuild/\nnode_modules/\ndrafts/*\n!drafts/*.tex\n');
    for (const file of ['chapters/old.aux', 'chapters/part/old.aux', 'chapters/build/out.pdf', 'drafts/old.log', 'tools/node_modules/pkg/index.js']) {
      fs.mkdirSync(path.dirname(path.join(repo.root, file)), { recursive: true });
      repo.write(file, 'output');
    }
    const ignored = await ignoredPaths(repo.root);
    assert.deepEqual(ignored.filter(file => file.endsWith('/')).sort(), ['chapters/build/', 'tools/node_modules/']);
    assert.ok(ignored.includes('chapters/part/old.aux'));
    // No match (check-ignore exits 1) still preserves individual files.
    repo.write('.gitignore', '*.aux\n');
    assert.deepEqual((await ignoredPaths(repo.root)).sort(), ['chapters/old.aux', 'chapters/part/old.aux']);
  } finally { repo.close(); }
});

test('only Git metadata lock files are filtered', async () => {
  const repo = repository();
  let report!: (event: string, file: string) => void;
  const watch = new PaperWatch({ check: async () => '', perFolder: false, watch: (_root, _options, listener) => {
    report = listener;
    return Object.assign(new EventEmitter(), { close() {} }) as fs.FSWatcher;
  } });
  try {
    await watch.lease('paper', repo.root);
    const before = watch.generation(repo.root);
    report('rename', '.git/refs/heads/main.lock');
    assert.equal(watch.generation(repo.root), before);
    report('change', 'yarn.lock');
    assert.notEqual(watch.generation(repo.root), before);
  } finally { watch.close(); repo.close(); }
});

test('a read during folder setup sees an edit made before the nested watcher starts', async t => {
  const repo = repository(), manuscripts = new Manuscripts();
  const chapters = path.join(repo.root, 'chapters'), readdir = fs.promises.readdir;
  fs.mkdirSync(path.join(chapters, 'part'), { recursive: true });
  repo.write('chapters/part/main.tex', 'Before');
  let resume!: () => void;
  t.mock.method(fs.promises, 'readdir', async (folder: string, options: { withFileTypes: true }) => {
    if (folder === chapters) await new Promise<void>(resolve => { resume = resolve; });
    return readdir(folder, options);
  });
  let checks = 0;
  const watch = new PaperWatch({
    perFolder: true, check: async () => String(++checks), debounceMs: 10,
    watch: () => Object.assign(new EventEmitter(), { close() {} }) as fs.FSWatcher,
  });
  manuscripts.watching = root => watch.generation(root);
  Object.assign(manuscripts, { start: (_id: string, _root: string, tree: string) => ({ tree, status: 'ready' }) });
  try {
    const ready = watch.lease('paper', repo.root);
    await until(() => !!resume);
    assert.equal(watch.generation(repo.root), undefined);
    const before = await manuscripts.state('paper', repo.root);
    assert.ok(ready);
    assert.equal(watch.lease('paper', repo.root), ready, 'another read waits for the same walk');
    const read = ready.then(() => manuscripts.state('paper', repo.root));
    repo.write('chapters/part/main.tex', 'After');
    resume();
    await ready;
    assert.equal(typeof watch.generation(repo.root), 'number');
    assert.notEqual((await read).build.tree, before.build.tree);
    assert.equal(checks, 0, 'setup itself never takes a snapshot');
  } finally { resume?.(); watch.close(); repo.close(); }
});

for (const method of ['readdir', 'lstat'] as const) test(`a ${method} failure during folder setup starts polling`, async t => {
  const repo = repository(), log: string[] = [];
  let checks = 0;
  const watch = new PaperWatch({ perFolder: true, check: async () => String(++checks), fallbackMs: 20, debounceMs: 10, log: message => log.push(message) });
  try {
    t.mock.method(fs.promises, method, async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); });
    await watch.lease('paper', repo.root);
    assert.match(log[0] || '', /EACCES/);
    assert.equal(watch.generation(repo.root), undefined);
    await until(() => checks > 0);
  } finally { watch.close(); repo.close(); }
});

test('new ignore rules supersede pending listings and restore skipped nested watches', async () => {
  const repo = repository(), listeners = new Map<string, (event: string, name: string) => void>(), checks: boolean[] = [];
  let finish!: (files: string[]) => void, listings = 0;
  const watch = new PaperWatch({
    perFolder: true, intervalMs: 0, debounceMs: 5,
    check: async (_root, git) => { checks.push(git); return 'same'; },
    ignored: async () => ++listings === 1 ? new Promise<string[]>(resolve => { finish = resolve; }) : ['chapters/build/'],
    watch: (target, _, listener) => {
      listeners.set(path.relative(repo.root, target), listener);
      return Object.assign(new EventEmitter(), { close() { listeners.delete(path.relative(repo.root, target)); } }) as fs.FSWatcher;
    },
  });
  const report = (folder: string, name: string) => listeners.get(folder)!('change', name);
  try {
    fs.mkdirSync(path.join(repo.root, 'chapters'));
    await watch.lease('paper', repo.root);
    report('', 'main.tex'); await until(() => checks.length === 1);
    report('', 'old.aux'); await until(() => !!finish);
    report('', '.gitignore');
    finish(['main.tex']);
    await new Promise(resolve => setImmediate(resolve));
    const before = watch.generation(repo.root);
    report('', 'main.tex');
    assert.notEqual(watch.generation(repo.root), before, 'a late ignore list cannot hide this edit');
    await until(() => listings === 2);
    const nested = path.join('chapters', 'build', 'part');
    fs.mkdirSync(path.join(repo.root, nested), { recursive: true });
    report('chapters', 'build');
    assert.ok(!listeners.has(nested));
    report(path.join('.git', 'info'), 'exclude');
    await until(() => listeners.has(nested) && checks.length === 4);
    assert.equal(checks.at(-1), true);
    report(nested, 'main.tex');
    await until(() => checks.length === 5);
    assert.equal(checks.at(-1), false);
  } finally { watch.close(); repo.close(); }
});

test('ignored files the paper is compiled with are reported, in folders watched for them', async () => {
  const repo = repository(), listeners = new Map<string, (event: string, name: string) => void>(), checks: boolean[] = [];
  let listings = 0;
  const watch = new PaperWatch({
    perFolder: true, intervalMs: 0, debounceMs: 5,
    check: async (_root, git) => { checks.push(git); return 'same'; },
    ignored: async () => { listings++; return ['gen/', 'out/', 'plot.pdf', 'other.pdf']; },
    watch: (target, _, listener) => {
      listeners.set(path.relative(repo.root, target), listener);
      return Object.assign(new EventEmitter(), { close() { listeners.delete(path.relative(repo.root, target)); } }) as fs.FSWatcher;
    },
  });
  const report = (folder: string, name: string) => listeners.get(folder)!('change', name);
  // The first check tells the views what the folder shows; the next one
  // changes nothing, after which Papilot lists what Git ignores.
  const learn = async () => {
    const [checked, listed] = [checks.length, listings];
    report('', 'main.tex'); await until(() => checks.length === checked + 1);
    report('', 'main.tex'); await until(() => checks.length === checked + 2 && listings === listed + 1);
    await new Promise(resolve => setImmediate(resolve));
  };
  const quiet = async (count: number, message: string) => { await sleep(60); assert.equal(checks.length, count, message); };
  try {
    for (const folder of ['gen', 'out/figures']) fs.mkdirSync(path.join(repo.root, folder), { recursive: true });
    await watch.lease('paper', repo.root);
    await learn();
    report('', 'plot.pdf'); report('gen', 'rules.tex');
    await quiet(2, 'what Git ignores is left out');
    // An ignored folder that is made again has no watcher of its own.
    report('', 'gen');
    await until(() => !listeners.has('gen'));
    await quiet(2, 'an ignored folder is left out');
    watch.expect(repo.root, ['plot.pdf', 'gen/rules.tex', 'out/figures/chart.pdf', 'missing/later.tex']);
    await watch.lease('paper', repo.root);
    for (const folder of ['gen', 'out', path.join('out', 'figures')]) assert.ok(listeners.has(folder), `${folder} is watched for the file expected in it`);
    report('', 'plot.pdf'); await until(() => checks.length === 3);
    report('gen', 'rules.tex'); await until(() => checks.length === 4);
    report(path.join('out', 'figures'), 'chart.pdf'); await until(() => checks.length === 5);
    // Another spelling of the name is the same file on most disks.
    report('gen', 'Rules.tex'); await until(() => checks.length === 6);
    report('', 'other.pdf'); report('gen', 'other.tex'); report('out', 'log.txt');
    await quiet(6, 'the other ignored files are still left out');
    // Made again, the folder may hold the file before its new watcher starts.
    report('', 'gen');
    await until(() => checks.length === 7);
    assert.ok(listeners.has('gen'));
    // The files stay expected when the paper is watched again later.
    watch.forget('paper');
    await watch.lease('paper', repo.root);
    await learn();
    report('gen', 'other.tex');
    await quiet(9, 'the other ignored files are left out again');
    report('gen', 'rules.tex'); await until(() => checks.length === 10);
    // A newer build looked for other files.
    watch.expect(repo.root, ['plot.pdf']);
    report('gen', 'rules.tex');
    await quiet(10, 'a file no longer looked for is left out');
    report('', 'plot.pdf'); await until(() => checks.length === 11);
    // TeX searches out// even when no copy exists yet in the ignored tree.
    watch.expect(repo.root, ['out//later.pdf']);
    await watch.lease('paper', repo.root);
    report(path.join('out', 'figures'), 'later.pdf'); await until(() => checks.length === 12);
    watch.expect(repo.root, []);
    report(path.join('out', 'figures'), 'later.pdf');
    await quiet(12, 'dropping a recursive search stops watching its inputs');
  } finally { watch.close(); repo.close(); }
});

test('a vanished subfolder loses its watch, but other subfolder errors start polling', async () => {
  const repo = repository(), watchers = new Map<string, EventEmitter>();
  let checks = 0;
  const watch = new PaperWatch({ check: async () => String(++checks), perFolder: true, fallbackMs: 50, debounceMs: 10, log: () => {}, watch: target => {
    const watcher = Object.assign(new EventEmitter(), { close() { watchers.delete(target); } });
    watchers.set(target, watcher);
    return watcher as fs.FSWatcher;
  } });
  try {
    const chapters = path.join(repo.root, 'chapters'), figures = path.join(repo.root, 'figures');
    fs.mkdirSync(chapters); fs.mkdirSync(figures);
    await watch.lease('paper', repo.root);
    await until(() => watchers.has(chapters) && watchers.has(figures));
    watchers.get(chapters)!.emit('error', Object.assign(new Error('gone'), { code: 'ENOENT' }));
    assert.ok(!watchers.has(chapters));
    assert.equal(typeof watch.generation(repo.root), 'number');
    watchers.get(figures)!.emit('error', Object.assign(new Error('limit'), { code: 'ENOSPC' }));
    assert.equal(watch.generation(repo.root), undefined);
    assert.equal(watchers.size, 0);
    await until(() => checks > 0);
  } finally { watch.close(); repo.close(); }
});

test('a watcher that fails falls back to polling, and says so once', async () => {
  const repo = repository(), checks: string[] = [], log: string[] = [];
  const watcher = new EventEmitter() as EventEmitter & { close(): void };
  let closed = 0;
  watcher.close = () => { closed++; };
  try {
    // fs.watch throws, as on an unsupported file system.
    // Watching folder by folder fails the same way, at once.
    const perFolder = new PaperWatch({ check: async () => '', perFolder: true, watch: () => { throw Object.assign(new Error('no'), { code: 'ENOSPC' }); }, fallbackMs: 60_000, log: message => log.push(message) });
    perFolder.lease('paper', repo.root);
    assert.equal(perFolder.generation(repo.root), undefined, 'a folder whose watch failed is polled');
    perFolder.close();
    log.length = 0;
    const throwing = new PaperWatch({ check: async root => { checks.push(root); return ''; }, perFolder: false, watch: () => { throw Object.assign(new Error('no'), { code: 'ENOSPC' }); }, fallbackMs: 150, debounceMs: 10, intervalMs: 10, log: message => log.push(message) });
    throwing.lease('paper', repo.root);
    assert.equal(throwing.generation(repo.root), undefined, 'a polled folder is never assumed unchanged');
    await until(() => checks.length >= 2);
    throwing.lease('paper', repo.root);
    assert.equal(log.length, 1);
    assert.match(log[0], /max_user_watches/);
    throwing.close();
    const settled = checks.length;
    await sleep(300);
    assert.equal(checks.length, settled, 'closing stops the poll');
    // fs.watch fails later, as when inotify runs out.
    checks.length = 0; log.length = 0;
    const failing = new PaperWatch({ check: async root => { checks.push(root); return ''; }, perFolder: false, watch: () => watcher as unknown as fs.FSWatcher, fallbackMs: 150, debounceMs: 10, intervalMs: 10, log: message => log.push(message) });
    await failing.lease('paper', repo.root);
    assert.equal(typeof failing.generation(repo.root), 'number');
    watcher.emit('error', Object.assign(new Error('gone'), { code: 'EPERM' }));
    assert.equal(closed, 1);
    assert.equal(failing.generation(repo.root), undefined);
    await until(() => checks.length >= 1);
    assert.equal(log.length, 1);
    failing.close();
  } finally { repo.close(); }
});

test('folders whose changes are not reported are polled', () => {
  assert.match(unwatchable('\\\\wsl$\\Ubuntu\\home\\paper', 'win32') || '', /WSL/);
  assert.match(unwatchable('\\\\server\\share\\paper', 'win32') || '', /network share/);
  assert.equal(unwatchable('C:\\papers\\one', 'win32'), null);
  assert.match(unwatchable('/mnt/c/Users/me/paper', 'linux', true) || '', /Windows drive/);
  assert.equal(unwatchable('/home/me/paper', 'darwin'), null);
});

test('closing the last client closes the watcher', async () => {
  const repo = repository(), opened: string[] = [];
  let closed = 0;
  try {
    const watch = new PaperWatch({
      check: async () => '', leaseMs: 300, perFolder: false,
      watch: (target, options, listener) => { opened.push(target); const watcher = fs.watch(target, options, listener); const close = watcher.close.bind(watcher); watcher.close = () => { closed++; close(); }; return watcher; },
    });
    // Several tabs and views renewing the same paper share one watcher.
    for (let i = 0; i < 5; i++) { watch.lease('paper', repo.root); await sleep(100); }
    assert.deepEqual(opened, [repo.root]);
    assert.equal(watch.size, 1);
    await sleep(500);
    assert.equal(watch.size, 0, 'no renewal for the lease closes the watcher');
    assert.equal(closed, 1);
    assert.deepEqual(watch.revisions(), {});
    // A removed or moved paper stops at once.
    watch.lease('paper', repo.root);
    watch.forget('paper');
    assert.equal(watch.size, 0);
    assert.equal(closed, 2);
    watch.close();
  } finally { repo.close(); }
});

// Editors such as Vim save by writing a new file and renaming it over the
// old one. Linux's per-file watches lose the file after the first such save,
// so Papilot watches folders there; both ways must see every save.
for (const perFolder of [false, true]) {
  // Papilot never watches recursively on Linux, because of exactly this.
  test(`saves that replace a file are seen every time (${perFolder ? 'per folder' : 'recursive'})`, { skip: !perFolder && process.platform === 'linux' && 'Node’s recursive watch on Linux loses replaced files' }, async () => {
    const repo = repository(), files: string[] = [];
    await settle();
    const watch = new PaperWatch({ check: async () => String(files.length), perFolder, debounceMs: 50, intervalMs: 50 });
    watch.on('change', () => files.push('change'));
    const replace = (name: string, text: string) => { const temporary = path.join(repo.root, `.${path.basename(name)}.swp`); fs.writeFileSync(temporary, text); fs.renameSync(temporary, path.join(repo.root, name)); };
    try {
      watch.lease('paper', repo.root);
      await sleep(300);
      for (let save = 1; save <= 3; save++) {
        replace('main.tex', `Save ${save}.\n`);
        await until(() => files.length === save);
        await sleep(200);
      }
      // A folder made after watching began is watched as well.
      fs.mkdirSync(path.join(repo.root, 'chapters'));
      await until(() => files.length === 4);
      await sleep(300);
      fs.writeFileSync(path.join(repo.root, 'chapters/one.tex'), 'One.\n');
      await until(() => files.length === 5);
      await sleep(200);
      replace('chapters/one.tex', 'One again.\n');
      await until(() => files.length === 6);
      await sleep(200);
      // A checkout removes a folder and makes it again at once.
      fs.rmSync(path.join(repo.root, 'chapters'), { recursive: true });
      fs.mkdirSync(path.join(repo.root, 'chapters'));
      fs.writeFileSync(path.join(repo.root, 'chapters/one.tex'), 'Checked out.\n');
      await until(() => files.length === 7);
      await sleep(400);
      fs.writeFileSync(path.join(repo.root, 'chapters/one.tex'), 'Edited after the checkout.\n');
      await until(() => files.length === 8);
    } finally { watch.close(); repo.close(); }
  });
}

test('the views hear of a change even when Papilot snapshotted it first', async () => {
  const repo = repository(), manuscripts = new Manuscripts(), changes: string[] = [];
  const watch = new PaperWatch({ check: (root, git) => manuscripts.observe(root, git), debounceMs: 200, intervalMs: 200 });
  manuscripts.watching = root => watch.generation(root);
  const snapshot = (reuse: boolean) => (manuscripts as unknown as { snapshot(root: string, reuse: boolean): Promise<string> }).snapshot(repo.root, reuse);
  watch.on('change', id => changes.push(id));
  try {
    await settle();
    watch.lease('paper', repo.root);
    repo.write('main.tex', 'First.\n');
    await until(() => changes.length === 1);
    await sleep(300);
    // Papilot writes and snapshots at once, as after applying a task or an
    // Overleaf sync, before the watcher's check runs.
    repo.write('main.tex', 'Written by Papilot.\n');
    const written = await snapshot(false);
    await until(() => changes.length === 2);
    assert.equal(await snapshot(true), written);
  } finally { watch.close(); repo.close(); }
});

for (const rule of ['info/attributes', 'config', 'core.attributesFile', 'symlink', 'intermediate symlink', 'include.path', 'ignored .gitattributes']) {
  test(`an open PDF follows Git ${rule} changes without manuscript edits`, async t => {
    try { for (const command of ['latexmk', 'pdflatex']) execFileSync(command, ['--version'], { stdio: 'ignore' }); }
    catch { return t.skip('needs TeX Live'); }
    const repo = repository(), manuscripts = new Manuscripts();
    let ignored: string[] = [];
    const watch = new PaperWatch({
      check: (root, git) => manuscripts.observe(root, git), debounceMs: 20, intervalMs: 20,
      ignored: async root => ignored = await ignoredPaths(root),
    });
    manuscripts.watching = root => watch.generation(root);
    const external = path.join(DATA, rule);
    const text = async () => {
      await manuscripts.state('paper', repo.root);
      await until(() => manuscripts.cachedBuild('paper')?.status !== 'building', 30_000);
      const { build } = await manuscripts.state('paper', repo.root);
      assert.ok(build.current && build.key, build.error);
      return (await pdfWords(manuscripts.pdf('paper', build.key), 0)).words.map(word => word[0]);
    };
    try {
      repo.git('config', 'filter.case.clean', rule === 'config' ? 'cat' : 'sed s/One/UPPER/g');
      if (rule === 'config') repo.write('.git/info/attributes', '*.tex filter=case\n');
      if (rule === 'ignored .gitattributes') {
        repo.write('.gitignore', '*.aux\n.gitattributes\n');
        repo.write('.gitattributes', '');
      }
      if (rule === 'symlink') {
        if (process.platform === 'win32') return t.skip('requires symlink privileges');
        fs.writeFileSync(external + '.real', '');
        fs.symlinkSync(external + '.real', external);
        repo.git('config', 'core.attributesFile', external);
      }
      if (rule === 'intermediate symlink' || rule === 'include.path') {
        fs.writeFileSync(external + '.a', '');
        fs.writeFileSync(external + '.b', '*.tex filter=case\n');
        if (rule === 'intermediate symlink') {
          if (process.platform === 'win32') return t.skip('requires symlink privileges');
          fs.symlinkSync(path.basename(external) + '.a', external + '.current');
          fs.symlinkSync(external + '.current', external);
          repo.git('config', 'core.attributesFile', external);
        } else {
          repo.git('config', '--file', external, 'core.attributesFile', external + '.a');
          repo.git('config', 'include.path', external);
        }
      }
      if (rule === 'core.attributesFile') {
        fs.writeFileSync(external, '');
        repo.git('config', rule, external);
      }
      await settle();
      await watch.lease('paper', repo.root);
      assert.ok((await text()).includes('One.'));
      if (rule === 'ignored .gitattributes') {
        repo.write('main.aux', 'first');
        await until(() => watch.revisions().paper !== undefined);
        repo.write('main.aux', 'second');
        await until(() => ignored.includes('.gitattributes'));
      }
      const revision = watch.revisions().paper;
      if (rule === 'config') repo.git('config', 'filter.case.clean', 'sed s/One/UPPER/g');
      else if (rule === 'ignored .gitattributes') repo.write('.gitattributes', '*.tex filter=case\n');
      else if (rule === 'symlink') fs.writeFileSync(external + '.real', '*.tex filter=case\n');
      else if (rule === 'intermediate symlink') {
        fs.symlinkSync(external + '.b', external + '.tmp');
        fs.renameSync(external + '.tmp', external + '.current');
      } else if (rule === 'include.path') repo.git('config', '--file', external, 'core.attributesFile', external + '.b');
      else if (rule === 'info/attributes') repo.write('.git/info/attributes', '*.tex filter=case\n');
      else {
        fs.writeFileSync(external + '.tmp', '*.tex filter=case\n');
        fs.renameSync(external + '.tmp', external);
      }
      assert.match(repo.git('check-attr', 'filter', 'main.tex'), /filter: case/);
      await until(() => watch.revisions().paper !== revision);
      assert.ok((await text()).includes('UPPER.'));
    } finally { watch.close(); repo.close(); }
  });
}

test('conditional includes follow directory symlinks and rewatch the new attributes file', { skip: process.platform === 'win32' && 'requires symlink privileges' }, async () => {
  const repo = repository();
  const watch = new PaperWatch({ check: async () => repo.git('check-attr', 'filter', 'main.tex'), debounceMs: 20, intervalMs: 20 });
  const folder = fs.mkdtempSync(path.join(DATA, 'includes-'));
  try {
    for (const name of ['a', 'b']) {
      const dir = path.join(folder, name);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'attrs'), '*.tex filter=' + name + '\n');
      repo.git('config', '--file', path.join(dir, 'config'), 'core.attributesFile', path.join(dir, 'attrs'));
    }
    fs.symlinkSync('a', path.join(folder, 'current'));
    repo.git('config', 'includeIf.onbranch:main.path', path.join(folder, 'current', 'config'));
    await watch.lease('paper', repo.root);
    assert.match(repo.git('check-attr', 'filter', 'main.tex'), /filter: a/);
    const change = async (write: () => void, filter: RegExp) => {
      const before = watch.revisions().paper;
      write();
      await until(() => watch.revisions().paper !== before);
      assert.match(repo.git('check-attr', 'filter', 'main.tex'), filter);
      assert.ok(watch.generation(repo.root));
    };
    fs.symlinkSync('b', path.join(folder, 'next'));
    await change(() => fs.renameSync(path.join(folder, 'next'), path.join(folder, 'current')), /filter: b/);
    await change(() => fs.writeFileSync(path.join(folder, 'b', 'attrs'), '*.tex filter=case\n'), /filter: case/);
    const config = path.join(folder, 'b', 'config');
    await change(() => fs.writeFileSync(config, ''), /filter: unspecified/);
    await change(() => repo.git('config', '--file', config, 'core.attributesFile', path.join(folder, 'a', 'attrs')), /filter: a/);
  } finally { watch.close(); repo.close(); }
});

for (const rule of ['config', 'info/attributes', 'core.attributesFile']) {
  test('a symlinked ' + rule + ' follows replacement targets', { skip: process.platform === 'win32' && 'requires symlink privileges' }, async () => {
    const repo = repository();
    const watch = new PaperWatch({ check: async () => 'same', debounceMs: 20, intervalMs: 20 });
    try {
      const link = rule === 'core.attributesFile' ? path.join(DATA, 'attrs') : path.join(repo.root, '.git', rule);
      if (rule === 'core.attributesFile') repo.git('config', rule, link);
      const file = path.join(DATA, 'rules');
      if (rule === 'config') fs.renameSync(link, file);
      else fs.writeFileSync(file, '');
      fs.symlinkSync(file, link);
      await watch.lease('paper', repo.root);
      const change = async (write: () => void) => {
        const before = watch.revisions().paper;
        write();
        await until(() => watch.revisions().paper !== before);
        assert.ok(watch.generation(repo.root));
      };
      await change(() => fs.appendFileSync(file, '# edit\n'));
      fs.copyFileSync(file, file + '.next');
      fs.symlinkSync(file + '.next', link + '.tmp');
      await change(() => fs.renameSync(link + '.tmp', link));
      await change(() => fs.appendFileSync(file + '.next', '# another edit\n'));
    } finally { watch.close(); repo.close(); }
  });
}

test('manual recompile reads disk even when no watcher event arrived', async () => {
  const repo = repository(), manuscripts = new Manuscripts();
  manuscripts.watching = () => 1;
  // Record the tree handed to the compiler without starting TeX.
  Object.assign(manuscripts, { start: (_id: string, _root: string, tree: string) => ({ tree, status: 'ready' }) });
  try {
    const read = async (rebuild = false) => (await manuscripts.state('paper', repo.root, rebuild)).build.tree;
    const first = await read();
    repo.write('main.tex', 'An edit before the event.\n');
    assert.equal(await read(), first);
    assert.notEqual(await read(true), first);
  } finally { repo.close(); }
});

test('a new lease never reuses a snapshot taken under an earlier one', async () => {
  const repo = repository(), manuscripts = new Manuscripts();
  const watch = new PaperWatch({ check: (root, git) => manuscripts.observe(root, git), leaseMs: 200 });
  manuscripts.watching = root => watch.generation(root);
  const snapshot = (reuse: boolean) => (manuscripts as unknown as { snapshot(root: string, reuse: boolean): Promise<string> }).snapshot(repo.root, reuse);
  try {
    await settle();
    watch.lease('paper', repo.root);
    const first = await snapshot(true);
    assert.equal(await snapshot(true), first, 'an unchanged watched folder reuses its snapshot');
    // The tab is hidden past its lease; meanwhile another editor saves.
    await sleep(400);
    assert.equal(watch.size, 0);
    repo.write('main.tex', 'Edited while nobody watched.\n');
    watch.lease('paper', repo.root);
    assert.notEqual(await snapshot(true), first);
  } finally { watch.close(); repo.close(); }
});

test('a Markdown build’s note sections are worked out once, so later reads have them at once', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-markdown-sections-')), rendered = path.join(folder, 'notes.md');
  fs.writeFileSync(rendered, '# One\n\nText.\n\n## Two\n\nMore.\n');
  const manuscripts = new Manuscripts() as any;
  try {
    manuscripts.remember('paper', 'md-key', rendered, folder, '', 'notes.md');
    const first = await manuscripts.noteSections('paper', 'md-key', []);
    assert.deepEqual(first.sections.map((section: { title: string }) => section.title), ['One', 'Two']);
    // The manuscript read waits for the sections only until setImmediate.
    const pending = Symbol('pending');
    const again = await Promise.race([manuscripts.noteSections('paper', 'md-key', []), new Promise(resolve => setImmediate(resolve, pending))]);
    assert.notEqual(again, pending, 'the sections are ready within the same read');
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

// Counts the Git processes Papilot starts, through a wrapper first on PATH.
// Windows finds git.exe without running a script, so this runs elsewhere.
test('an idle paper runs no Git, and one external edit takes one snapshot', { skip: process.platform === 'win32' && 'needs a POSIX shell wrapper for git' }, async () => {
  const repo = repository(), bin = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-git-shim-')), log = path.join(bin, 'calls.log');
  const real = execFileSync('sh', ['-c', 'command -v git']).toString().trim();
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\nexec "${real}" "$@"\n`, { mode: 0o755 });
  // Count the command independently of per-invocation Git configuration.
  const calls = () => {
    try { return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(call => call.replace(/^(?:-c \S+ )+/, '')); }
    catch { return []; }
  };
  const PATH = process.env.PATH;
  process.env.PATH = bin + path.delimiter + PATH;
  const manuscripts = new Manuscripts(), changes: string[] = [];
  const watch = new PaperWatch({ check: (root, git) => manuscripts.observe(root, git), ignored: ignoredPaths, debounceMs: 200, intervalMs: 5000 });
  manuscripts.watching = root => watch.generation(root);
  watch.on('change', id => changes.push(id));
  try {
    // The view opened the paper: one snapshot, as before.
    await manuscripts.observe(repo.root, false);
    await settle();
    await watch.lease('paper', repo.root);
    fs.rmSync(log, { force: true });
    await sleep(1500);
    assert.deepEqual(calls(), [], 'an idle paper starts no Git process');
    assert.deepEqual(changes, []);

    repo.write('main.tex', '\\documentclass{article}\\begin{document}Two.\\end{document}\n');
    await until(() => changes.length === 1);
    await sleep(800);
    assert.deepEqual(changes, ['paper'], 'one push for one edit');
    assert.equal(calls().filter(call => call === 'write-tree').length, 1, 'one snapshot for one edit');
    assert.deepEqual(calls().filter(call => call.startsWith('status')), [], 'the status waits for a view to ask');

    // The view reads the manuscript the push announced: the watcher's
    // snapshot still shows the folder, so none is taken again.
    fs.rmSync(log, { force: true });
    const before = calls().length;
    const tree = await (manuscripts as unknown as { snapshot(root: string, reuse: boolean): Promise<string> }).snapshot(repo.root, true);
    assert.match(tree, /^[0-9a-f]{40,64}$/);
    assert.equal(calls().length, before, 'the view reuses the watcher’s snapshot');

    // Snapshotting writes objects and Papilot's own state under .git, which
    // must not wake the watcher again.
    await sleep(1500);
    assert.deepEqual(calls(), []);
    assert.deepEqual(changes, ['paper']);

    // Saving a file with the same content changes nothing a view shows.
    repo.write('main.tex', '\\documentclass{article}\\begin{document}Two.\\end{document}\n');
    await sleep(5500);
    assert.deepEqual(changes, ['paper'], 'an unchanged tree is not pushed');
  } finally {
    process.env.PATH = PATH;
    watch.close();
    fs.rmSync(bin, { recursive: true, force: true });
    repo.close();
  }
});

async function watchedApp() {
  const repo = repository();
  const { Store } = await import('../src/server/store.ts');
  const { Workspace } = await import('../src/server/workspace.ts');
  const { buildApp, gitQueue } = await import('../src/server/app.ts');
  class Agent extends EventEmitter { ready = false; async request() { return {}; } start = async () => {}; respond() {} reject() {} close() {} }
  const store = new Store(':memory:'), review = { url: 'http://unused', token: '', get: async () => ({ cursor: 0, feedback: [] }) as any, post: async () => ({}) as any };
  const workspace = new Workspace(store, new Agent() as any, async () => review, { claude: new Agent() as any, antigravity: new Agent() as any });
  store.saveProject({ id: 'paper', path: repo.root, name: 'Paper', createdAt: 1 });
  const manuscripts = new Manuscripts();
  const app = await buildApp({ listener: { kind: 'local', port: 7274, publicOrigin: '', owner: '' }, store, workspace, manuscripts, csrf: 'csrf', serialGit: gitQueue(), dist: null, version: 'test', connectReview: async () => review });
  const headers = { host: '127.0.0.1:7274', origin: 'http://127.0.0.1:7274', 'x-papilot-token': 'csrf' };
  const state = async (query = '') => (await app.inject({ method: 'GET', url: '/api/state' + query, headers })).json();
  const close = async () => { await app.close(); workspace.close(); store.close(); repo.close(); };
  return { repo, manuscripts, app, headers, state, close, store, review };
}

function mockMissingIndexCopy(t: TestContext, root: string) {
  const copy = fs.promises.copyFile;
  t.mock.method(fs.promises, 'copyFile', async (from: string, to: string) => {
    if (from === path.join(root, '.git', 'index')) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return copy(from, to);
  });
}

for (const cone of [true, false]) for (const edit of ['delete', 'rename', 'restore', 'untracked']) {
  test(`observe sparse manuscript ${edit} (${cone ? 'cone' : 'non-cone'})`, async t => {
    const repo = repository(), manuscripts = new Manuscripts();
    try {
      const observe = async () => (await manuscripts.observe(repo.root, false)).split('\0')[0];
      const file = 'paper/sections/method.tex', added = 'paper/other/new.tex';
      const write = (name: string, text: string) => {
        fs.mkdirSync(path.dirname(path.join(repo.root, name)), { recursive: true });
        repo.write(name, text);
      };
      write(file, 'original');
      repo.git('add', file);
      repo.git('commit', '-qm', 'Add method');
      if (cone) repo.git('sparse-checkout', 'set', '--cone', '--sparse-index', 'paper/other');
      else repo.git('sparse-checkout', 'set', '--no-cone', '/*', '!/paper/sections/');
      await observe();
      if (edit === 'delete' || edit === 'rename') repo.git('rm', '--sparse', file);
      if (edit === 'rename') {
        write(added, 'original');
        repo.git('add', added);
      }
      if (edit === 'restore') write(file, 'modified');
      if (edit === 'untracked') {
        write('paper/sections/new.tex', 'new');
        write('paper/sections/ignored.aux', 'ignored');
      }
      const check = async () => {
        const tree = await observe();
        if (edit === 'restore') assert.equal(repo.git('show', tree + ':' + file), 'modified');
        else if (edit === 'untracked') {
          assert.equal(repo.git('show', tree + ':' + file), 'original');
          assert.equal(repo.git('show', tree + ':paper/sections/new.tex'), 'new');
          assert.equal(repo.git('ls-tree', tree, 'paper/sections/ignored.aux'), '');
        } else assert.equal(tree, repo.git('write-tree').trim());
        repo.git('fsck');
      };
      await check();
      mockMissingIndexCopy(t, repo.root);
      fs.rmSync(path.join(repo.root, '.git/papilot/working-index'));
      await check();
    } finally { repo.close(); }
  });
}

for (const mode of ['100755', '120000']) test(`observe restores indexed mode ${mode} after a cached deletion`, async () => {
  const repo = repository(), manuscripts = new Manuscripts();
  try {
    const observe = async () => (await manuscripts.observe(repo.root, false)).split('\0')[0];
    const file = 'main.tex';
    if (mode === '100755') {
      repo.git('config', 'core.filemode', 'false');
      repo.git('add', '--chmod=+x', file);
    } else {
      repo.git('config', 'core.symlinks', 'false');
      repo.write(file, 'target.tex');
      const oid = repo.git('hash-object', '-w', file).trim();
      repo.git('update-index', '--cacheinfo', mode, oid, file);
    }
    const expected = repo.git('write-tree').trim();
    assert.equal(await observe(), expected);
    fs.unlinkSync(path.join(repo.root, file));
    assert.equal(repo.git('ls-tree', await observe(), file), '');
    repo.git('checkout-index', '--', file);
    for (let pass = 0; pass < 2; pass++) assert.equal(await observe(), expected);
  } finally { repo.close(); }
});

test('observe drops cached untracked files when ignore rules change', async () => {
  const repo = repository(), manuscripts = new Manuscripts();
  try {
    const entry = async () => repo.git('ls-tree', (await manuscripts.observe(repo.root, false)).split('\0')[0], 'new.tex');
    repo.write('new.tex', 'draft');
    assert.match(await entry(), /new\.tex/);
    repo.write('.gitignore', 'new.tex\n');
    assert.equal(await entry(), '');
    assert.equal(await entry(), '');
    repo.write('.gitignore', '');
    assert.match(await entry(), /new\.tex/);
  } finally { repo.close(); }
});

for (const staged of [false, true]) test(`observe follows repeated edits with core.ignoreStat (staged ${staged})`, async () => {
  const repo = repository(), manuscripts = new Manuscripts();
  try {
    repo.git('config', 'core.ignoreStat', 'true');
    await manuscripts.observe(repo.root, false);
    if (staged) {
      repo.write('main.tex', 'intermediate');
      repo.git('add', 'main.tex');
    }
    const entries = repo.git('ls-files', '-sv');
    for (const text of ['first edit', 'final edit on disk']) {
      repo.write('main.tex', text);
      const tree = (await manuscripts.observe(repo.root, false)).split('\0')[0];
      assert.equal(repo.git('show', tree + ':main.tex'), text);
      assert.equal(repo.git('ls-files', '-sv'), entries);
    }
  } finally { repo.close(); }
});

test('observe follows staged executable changes with a cached index and core.filemode=false', async () => {
  const repo = repository(), manuscripts = new Manuscripts();
  try {
    repo.git('config', 'core.filemode', 'false');
    await manuscripts.observe(repo.root, false);
    for (const change of ['+x', '-x']) {
      repo.git('add', '--chmod=' + change, 'main.tex');
      const tree = (await manuscripts.observe(repo.root, false)).split('\0')[0];
      assert.equal(tree, repo.git('write-tree').trim());
    }
    repo.git('fsck');
  } finally { repo.close(); }
});

for (const staged of [false, true]) test(`observe expands a compressed sparse index (staged executable ${staged})`, async t => {
  const repo = repository(), manuscripts = new Manuscripts();
  try {
    const file = 'paper/sections/method.tex';
    fs.mkdirSync(path.dirname(path.join(repo.root, file)), { recursive: true });
    repo.write(file, 'original');
    repo.git('add', file);
    repo.git('commit', '-qm', 'Add method');
    if (staged) {
      repo.git('config', 'core.filemode', 'false');
      repo.write(file, 'staged');
      repo.git('add', '--chmod=+x', file);
    }
    const expected = repo.git('write-tree').trim();
    repo.git('sparse-checkout', 'set', '--cone', '--sparse-index', 'paper/other');
    assert.match(repo.git('ls-files', '--sparse', '-s'), /^040000 .*\tpaper\/sections\/$/m);
    const check = async () => {
      const tree = (await manuscripts.observe(repo.root, false)).split('\0')[0];
      repo.git('fsck');
      assert.equal(tree, expected);
      assert.equal(repo.git('ls-tree', tree, file).split(' ')[0], staged ? '100755' : '100644');
      assert.equal(repo.git('show', tree + ':' + file), staged ? 'staged' : 'original');
      assert.equal(fs.existsSync(path.join(repo.root, file)), false);
    };
    await check();
    // Rebuild without either index copy.
    mockMissingIndexCopy(t, repo.root);
    fs.rmSync(path.join(repo.root, '.git/papilot/working-index'));
    await check();
  } finally { repo.close(); }
});

for (const kind of ['manual', 'assume', 'combined', 'sparse']) test(`observe retains staged skipped entries when rebuilding the snapshot (${kind})`, async t => {
  const repo = repository(), manuscripts = new Manuscripts();
  try {
    const observe = async () => (await manuscripts.observe(repo.root, false)).split('\0')[0];
    await observe();
    repo.write('main.tex', 'staged edit');
    repo.git('add', 'main.tex');
    const expected = repo.git('write-tree').trim();
    if (kind === 'sparse') repo.git('sparse-checkout', 'set', '--no-cone', '/.gitignore');
    else {
      if (kind === 'combined' || kind === 'assume') repo.git('update-index', '--assume-unchanged', 'main.tex');
      if (kind !== 'assume') repo.git('update-index', '--skip-worktree', 'main.tex');
      fs.unlinkSync(path.join(repo.root, 'main.tex'));
    }
    const flags = repo.git('ls-files', '-v', 'main.tex');
    assert.equal(flags.trim(), (kind === 'assume' ? 'h ' : kind === 'combined' ? 's ' : 'S ') + 'main.tex');
    assert.equal(await observe(), expected);
    mockMissingIndexCopy(t, repo.root);
    assert.equal(await observe(), expected);
    assert.equal(repo.git('ls-files', '-v', 'main.tex'), flags);
    assert.equal(fs.existsSync(path.join(repo.root, 'main.tex')), false);
  } finally { repo.close(); }
});

test('observe retains absent skipped files across flag changes and a cached snapshot', async () => {
  const repo = repository(), manuscripts = new Manuscripts();
  try {
    const observe = async () => (await manuscripts.observe(repo.root, false)).split('\0')[0];
    const original = await observe();
    repo.git('update-index', '--skip-worktree', 'main.tex');
    fs.unlinkSync(path.join(repo.root, 'main.tex'));
    assert.equal(await observe(), original);
    repo.write('main.tex', 'present edit');
    assert.equal(repo.git('show', await observe() + ':main.tex'), 'present edit');
    fs.unlinkSync(path.join(repo.root, 'main.tex'));
    assert.equal(await observe(), original);
    assert.equal(repo.git('ls-files', '-v', 'main.tex').trim(), 'S main.tex');
    repo.git('update-index', '--no-skip-worktree', 'main.tex');
    assert.equal(repo.git('ls-tree', await observe(), 'main.tex'), '');
  } finally { repo.close(); }
});

for (const flag of ['', '--assume-unchanged', '--skip-worktree']) {
  for (const trust of [true, false]) test(`observe detects fixed-mtime rewrites (${flag || 'normal'}, trustctime=${trust})`, async () => {
    const repo = repository(), manuscripts = new Manuscripts();
    try {
      const write = (text: string) => {
        repo.write('main.tex', text);
        fs.utimesSync(path.join(repo.root, 'main.tex'), 1_600_000_000, 1_600_000_000);
      };
      repo.git('config', 'core.trustctime', String(trust));
      write('first\n');
      repo.git('add', 'main.tex');
      if (flag) repo.git('update-index', flag, 'main.tex');
      const flags = repo.git('ls-files', '-v');
      const observe = async () => (await manuscripts.observe(repo.root, false)).split('\0')[0];
      assert.equal(repo.git('show', await observe() + ':main.tex'), 'first\n');
      write('other\n');
      assert.equal(repo.git('show', await observe() + ':main.tex'), 'other\n');
      assert.equal(repo.git('ls-files', '-v'), flags);
      assert.equal(repo.git('show', ':main.tex'), 'first\n');
    } finally { repo.close(); }
  });
}

test('pending-sync DELETE requires the displayed revision and notification state', async () => {
  const { repo, app, headers, store, close } = await watchedApp();
  try {
    const pending = { id: 'sync:1', notifyPending: true, note: 'Check second edit', files: ['main.tex'],
      syncedAt: 1, added: 1, removed: 0, base: 'before', target: 'after', diffSummary: '+edit' };
    store.saveTask({ id: 't', projectId: 'paper', name: 'target', title: 'Target', instructions: '', worktree: repo.root,
      threadId: null, turnId: null, model: null, status: 'reviewing', createdAt: 1, updatedAt: 1, feedbackCursor: 0,
      error: null, review: null, pendingManuscriptSync: pending });
    const dismiss = async (query: string) => {
      const response = await app.inject({ method: 'DELETE', url: '/api/tasks/t/pending-sync' + query, headers });
      assert.equal(response.statusCode, 200);
      return response.json().pendingManuscriptSync;
    };
    for (const query of ['', '?revision=sync%3A1', '?revision=old&notifyPending=true', '?revision=sync%3A1&notifyPending=false']) {
      assert.deepEqual(await dismiss(query), pending);
      assert.deepEqual(store.task('t').pendingManuscriptSync, pending);
    }
    assert.equal(await dismiss('?revision=sync%3A1&notifyPending=true'), null);
    assert.equal(store.task('t').pendingManuscriptSync, null);
  } finally { await close(); }
});

for (const sparse of [false, true]) test(`state invalidates sync discovery after a receiver merge abort (sparse: ${sparse})`, async () => {
  const { taskSyncRevision } = await import('../src/web/refresh.ts');
  const { repo, app, headers, store, close } = await watchedApp();
  try {
    fs.mkdirSync(path.join(repo.root, 'excluded'));
    repo.write('excluded/file.tex', 'outside');
    repo.git('add', '.');
    repo.git('commit', '-qm', 'add excluded directory');
    repo.git('switch', '-qc', 'other');
    repo.write('main.tex', 'other');
    repo.git('commit', '-qam', 'other');
    repo.git('switch', '-q', 'main');
    repo.write('main.tex', 'ours');
    repo.git('commit', '-qam', 'ours');
    for (const id of ['a', 'b', 'c']) {
      const worktree = fs.mkdtempSync(path.join(DATA, id));
      repo.git('worktree', 'add', '-q', '--detach', worktree, 'HEAD');
      store.saveTask({ id, projectId: 'paper', name: id, title: id, instructions: '', worktree,
        threadId: null, turnId: null, model: null, status: 'reviewing', createdAt: 1, updatedAt: 1, feedbackCursor: 0, error: null, review: null });
    }
    const receiver = store.task('b').worktree;
    const git = (...args: string[]) => repo.git('-C', receiver, ...args);
    if (sparse) {
      git('sparse-checkout', 'set', '--cone', '--sparse-index', 'included');
      assert.match(git('ls-files', '--sparse', '-s'), /^040000 .*\texcluded\/$/m);
    }
    assert.throws(() => git('merge', 'other'));
    assert.match(git('ls-files', '-u'), /main.tex/);
    const read = (tag = '') => app.inject({ url: '/api/state?paper=paper', headers: { ...headers, 'if-none-match': tag } });
    const blocked = await read();
    const revision = (response: typeof blocked) => taskSyncRevision(response.json(), store.task('a'));
    assert.ok(revision(blocked));
    assert.equal((await read(String(blocked.headers.etag))).statusCode, 304);
    git('merge', '--abort');
    const recovered = await read(String(blocked.headers.etag));
    assert.equal(recovered.statusCode, 200);
    assert.notEqual(revision(recovered), revision(blocked));
    const manual = await app.inject({ url: '/api/state', headers });
    assert.equal(revision(manual), revision(recovered));
    assert.notEqual(blocked.json().taskSyncRevisions.paper, recovered.json().taskSyncRevisions.paper);
  } finally { await close(); }
});

test('a sync diff read between a manuscript edit and a quick revert invalidates the open preview', async () => {
  const { repo, app, headers, state, close, manuscripts, store, review } = await watchedApp();
  try {
    const { Repo } = await import('../engine/src/core/git.ts');
    const { TaskSync } = await import('../engine/src/core/sync.ts');
    const { syncPreview } = await import('../engine/src/core/sync-diff.ts');
    const git = new Repo(repo.root);
    review.get = async () => syncPreview(git, git.rev('HEAD'), await TaskSync.manuscriptTreeAsync(git, ['.']), true);
    const worktree = fs.mkdtempSync(path.join(DATA, 'target-'));
    repo.git('worktree', 'add', '-q', '--detach', worktree, 'HEAD');
    store.saveTask({ id: 't', projectId: 'paper', name: 'target', title: 'Target', instructions: '', worktree,
      threadId: null, turnId: null, model: null, status: 'reviewing', createdAt: 1, updatedAt: 1, feedbackCursor: 0, error: null, review: null });
    const revision = async () => (await state('?paper=paper')).paperRevisions.paper;
    const diff = async () => {
      const response = await app.inject({ url: '/api/tasks/t/manuscript-updates?diff=1', headers });
      assert.equal(response.statusCode, 200, response.body);
      return response.json().changes[0].diff;
    };
    await settle();
    await revision();
    await until(() => manuscripts.watching?.(repo.root) !== undefined);
    repo.write('main.tex', 'first\n');
    let first = await revision();
    for (let i = 0; !first && i < 50; i++) { await sleep(100); first = await revision(); }
    assert.ok(first);
    repo.write('main.tex', 'other\n');
    assert.match(await diff(), /\+other/);
    repo.write('main.tex', 'first\n');
    let next = first;
    for (let i = 0; next === first && i < 80; i++) { await sleep(100); next = await revision(); }
    assert.ok(next > first, 'the settled snapshot must invalidate the intermediate preview');
    assert.match(await diff(), /\+first/);
  } finally { await close(); }
});

test('chat-only state polls report same-size, same-mtime edits with core.trustctime disabled', async () => {
  const { repo, manuscripts, state, close } = await watchedApp();
  try {
    repo.git('config', 'core.trustctime', 'false');
    const write = (text: string) => {
      repo.write('main.tex', text);
      fs.utimesSync(path.join(repo.root, 'main.tex'), 1_600_000_000, 1_600_000_000);
    };
    const revision = async () => (await state('?paper=paper')).paperRevisions.paper as number | undefined;
    await settle();
    await revision();
    await until(() => manuscripts.watching?.(repo.root) !== undefined);
    write('first\n');
    let first = await revision();
    const deadline = Date.now() + 5000;
    while (!first && Date.now() < deadline) { await sleep(100); first = await revision(); }
    assert.ok(first);
    write('other\n');
    let next = first;
    // The watcher coalesces writes for up to five seconds.
    for (let i = 0; i < 4 && next === first; i++) { await sleep(2000); next = (await revision()) ?? first; }
    assert.ok(next > first, 'the chat poll must invalidate its manuscript preview');
    const [tree] = (await manuscripts.observe(repo.root, false)).split('\0');
    assert.equal(repo.git('show', tree + ':main.tex'), 'other\n');
  } finally { await close(); }
});

for (const first of ['state', 'manuscript', 'git']) test(`the first ${first} read leases the paper before the next workspace state`, async () => {
  const { repo, manuscripts, app, headers, state, close } = await watchedApp();
  try {
    assert.deepEqual((await state()).paperRevisions, {}, 'nothing is watched until a client shows a paper');
    assert.deepEqual((await state('?paper=unknown')).paperRevisions, {});
    await settle();
    if (first === 'state') assert.deepEqual((await state('?paper=paper')).paperRevisions, {});
    else {
      Object.assign(manuscripts, { start: (_id: string, _root: string, tree: string) => ({ tree, status: 'ready' }) });
      const response = await app.inject({ method: 'GET', url: '/api/projects/paper/' + first, headers });
      assert.equal(response.statusCode, 200, response.body);
    }
    if (first === 'state') await until(() => manuscripts.watching?.(repo.root) !== undefined);
    const generation = manuscripts.watching?.(repo.root);
    assert.equal(typeof generation, 'number');
    repo.write('main.tex', 'Changed elsewhere.\n');
    let revisions: Record<string, number> = {};
    const end = Date.now() + 3000;
    while (!revisions.paper && Date.now() < end) { await sleep(100); revisions = (await state()).paperRevisions; }
    assert.notEqual(manuscripts.watching?.(repo.root), generation);
    assert.equal(typeof revisions.paper, 'number', 'the edit moves the paper’s revision');
    // A build that starts or ends reaches a view without the event stream.
    const before = (await state('?paper=paper')).manuscriptRevision;
    manuscripts.emit('change', 'paper');
    assert.equal((await state('?paper=paper')).manuscriptRevision, before + 1);
  } finally {
    await close();
  }
});

test('lease readiness waits for overlapping event-driven folder additions', async () => {
  const repo = repository();
  fs.mkdirSync(path.join(repo.root, 'chapters/part'), { recursive: true });
  const watchers = new Map<string, EventEmitter & { listener: (event: string, file: string | Buffer | null) => void; close(): void }>();
  let releaseChapters!: () => void;
  const holdChapters = new Promise<void>(resolve => { releaseChapters = resolve; });
  const realReaddir = fs.promises.readdir;
  let held = false;
  (fs.promises as any).readdir = async (target: fs.PathLike, options?: any) => {
    if (!held && String(target) === path.join(repo.root, 'chapters')) { held = true; await holdChapters; }
    return realReaddir.call(fs.promises, target, options);
  };
  const fakeWatch = (target: string, _options: { recursive: boolean }, listener: (event: string, file: string | Buffer | null) => void) => {
    const watcher = Object.assign(new EventEmitter(), { listener, close() { watchers.delete(target); } });
    watchers.set(target, watcher);
    // Fire a concurrent parent event for chapters while the initial root walk runs.
    if (target === repo.root) queueMicrotask(() => watcher.listener('rename', 'chapters'));
    return watcher as unknown as fs.FSWatcher;
  };
  let checks = 0;
  const watch = new PaperWatch({ check: async () => String(++checks), perFolder: true, watch: fakeWatch, debounceMs: 20, intervalMs: 20 });
  try {
    let settled = false;
    const ready = Promise.resolve(watch.lease('paper', repo.root)).then(() => { settled = true; });
    await until(() => held);
    await sleep(30);
    assert.equal(settled, false, 'lease stays pending until overlapping nested additions attach');
    assert.equal(watch.generation(repo.root), undefined);
    releaseChapters();
    await ready;
    assert.ok(watchers.has(path.join(repo.root, 'chapters/part')), 'nested watcher attached before ready resolves');
    const before = watch.generation(repo.root);
    assert.equal(typeof before, 'number');
    watchers.get(path.join(repo.root, 'chapters/part'))!.listener('change', 'main.tex');
    await until(() => checks === 1);
    assert.notEqual(watch.generation(repo.root), before);
  } finally {
    (fs.promises as any).readdir = realReaddir;
    watch.close();
    repo.close();
  }
});

test('linked worktrees track shared Git configuration, attributes and ignore rules', async () => {
  const repo = repository();
  const worktreeTemp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-wt-')));
  fs.rmSync(worktreeTemp, { recursive: true, force: true });
  repo.git('worktree', 'add', '-q', '-b', 'wt', worktreeTemp);
  const worktree = fs.realpathSync.native(worktreeTemp);
  const infoDir = path.join(fs.realpathSync.native(path.join(repo.root, '.git')), 'info');
  const excludeFile = path.join(infoDir, 'exclude');
  fs.mkdirSync(infoDir, { recursive: true });
  fs.writeFileSync(excludeFile, 'appendix.tex\n');
  fs.writeFileSync(path.join(worktree, 'appendix.tex'), 'Hidden.\n');
  const watchers = new Map<string, EventEmitter & { listener: (event: string, file: string | Buffer | null) => void; close(): void }>();
  const fakeWatch = (target: string, _options: { recursive: boolean }, listener: (event: string, file: string | Buffer | null) => void) => {
    const key = fs.realpathSync.native(target);
    const watcher = Object.assign(new EventEmitter(), { listener, close() { watchers.delete(key); } });
    watchers.set(key, watcher);
    return watcher as unknown as fs.FSWatcher;
  };
  let checks = 0, listed = 0;
  let pendingList: Promise<unknown> = Promise.resolve();
  const watch = new PaperWatch({
    check: async () => { checks++; return 'same'; },
    ignored: async root => {
      const p = ignoredPaths(root);
      pendingList = p;
      const paths = await p;
      listed++;
      return paths;
    },
    perFolder: false,
    watch: fakeWatch,
    debounceMs: 20,
    intervalMs: 20,
  });
  try {
    await watch.lease('paper', worktree);
    assert.ok(watchers.has(infoDir), 'shared info directory is watched');
    // First event reports initial state; second learns appendix.tex is ignored.
    watchers.get(worktree)!.listener('change', 'appendix.tex');
    await until(() => checks === 1);
    watchers.get(worktree)!.listener('change', 'appendix.tex');
    await until(() => checks === 2 && listed === 1);
    // While ignored, edits to appendix.tex are skipped.
    watchers.get(worktree)!.listener('change', 'appendix.tex');
    await sleep(60);
    assert.equal(checks, 2);
    // Removing the exclusion rule in shared info/exclude invalidates the cache.
    fs.writeFileSync(excludeFile, '');
    watchers.get(infoDir)!.listener('change', 'exclude');
    await until(() => checks === 3);
    watchers.get(worktree)!.listener('change', 'appendix.tex');
    await until(() => checks === 4);
    watchers.get(infoDir)!.listener('change', 'attributes');
    await until(() => checks === 5);
    const configChanged = () => watchers.get(path.dirname(infoDir))!.listener('rename', 'config');
    const folder = fs.realpathSync.native(DATA);
    repo.git('config', 'core.attributesFile', path.join(folder, 'shared-attributes'));
    configChanged();
    await until(() => checks === 6);
    watchers.get(folder)!.listener('rename', 'shared-attributes');
    await until(() => checks === 7);
    repo.git('config', '--unset', 'core.attributesFile');
    configChanged();
    await until(() => checks === 8);
    assert.equal(watchers.has(folder), false, 'an obsolete external watch is closed');
  } finally {
    watch.close();
    await pendingList.catch(() => undefined);
    fs.rmSync(worktree, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    repo.close();
  }
});

test('a direct view read before a revert still announces the settled snapshot', async () => {
  const repo = repository();
  let state = 'A';
  const watchers = new Map<string, EventEmitter & { listener: (event: string, file: string | Buffer | null) => void; close(): void }>();
  const fakeWatch = (target: string, _options: { recursive: boolean }, listener: (event: string, file: string | Buffer | null) => void) => {
    const watcher = Object.assign(new EventEmitter(), { listener, close() { watchers.delete(target); } });
    watchers.set(target, watcher);
    return watcher as unknown as fs.FSWatcher;
  };
  const changes: number[] = [];
  const watch = new PaperWatch({ check: async () => state, perFolder: false, watch: fakeWatch, debounceMs: 50, intervalMs: 50 });
  watch.on('change', id => changes.push(watch.revisions()[id]));
  try {
    await watch.lease('paper', repo.root);
    watchers.get(repo.root)!.listener('change', 'main.tex');
    await until(() => changes.length === 1);
    // File changes to B, a focus read observes B directly, then file reverts to A before check runs.
    state = 'B';
    watchers.get(repo.root)!.listener('change', 'main.tex');
    watch.observed('paper');
    state = 'A';
    await until(() => changes.length === 2);
    assert.notEqual(changes[1], changes[0]);
  } finally {
    watch.close();
    repo.close();
  }
});

test('a file replaced by a directory during lstat still gets watched', async () => {
  const repo = repository();
  const target = path.join(repo.root, 'chapters');
  fs.writeFileSync(target, 'was a file\n');
  const watchers = new Map<string, EventEmitter & { listener: (event: string, file: string | Buffer | null) => void; close(): void }>();
  let releaseFirst!: () => void;
  const holdFirst = new Promise<void>(resolve => { releaseFirst = resolve; });
  const realLstat = fs.promises.lstat;
  let calls = 0;
  (fs.promises as any).lstat = async (p: fs.PathLike, options?: any) => {
    if (String(p) === target && calls++ === 0) {
      const stat = await realLstat.call(fs.promises, p, options);
      await holdFirst;
      return stat;
    }
    return realLstat.call(fs.promises, p, options);
  };
  const fakeWatch = (dir: string, _options: { recursive: boolean }, listener: (event: string, file: string | Buffer | null) => void) => {
    const watcher = Object.assign(new EventEmitter(), { listener, close() { watchers.delete(dir); } });
    watchers.set(dir, watcher);
    return watcher as unknown as fs.FSWatcher;
  };
  const watch = new PaperWatch({ check: async () => 'ok', perFolder: true, watch: fakeWatch, debounceMs: 20, intervalMs: 20 });
  try {
    await watch.lease('paper', repo.root);
    watchers.get(repo.root)!.listener('rename', 'chapters');
    await until(() => calls === 1);
    fs.rmSync(target);
    fs.mkdirSync(path.join(target, 'part'), { recursive: true });
    watchers.get(repo.root)!.listener('rename', 'chapters');
    releaseFirst();
    await until(() => watchers.has(path.join(target, 'part')));
  } finally {
    (fs.promises as any).lstat = realLstat;
    watch.close();
    repo.close();
  }
});

test('linked worktrees fall back on info watch errors and watch info created later', async () => {
  const repo = repository();
  const worktreeTemp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-wt-')));
  fs.rmSync(worktreeTemp, { recursive: true, force: true });
  repo.git('worktree', 'add', '-q', '-b', 'wt2', worktreeTemp);
  const worktree = fs.realpathSync.native(worktreeTemp);
  const commonDir = fs.realpathSync.native(path.join(repo.root, '.git'));
  const infoDir = path.join(commonDir, 'info');
  fs.rmSync(infoDir, { recursive: true, force: true });
  const watchers = new Map<string, EventEmitter & { listener: (event: string, file: string | Buffer | null) => void; close(): void }>();
  let failInfo = false;
  const fakeWatch = (dir: string, _options: { recursive: boolean }, listener: (event: string, file: string | Buffer | null) => void) => {
    const key = fs.realpathSync.native(dir);
    if (failInfo && key === infoDir) throw Object.assign(new Error('limit'), { code: 'ENOSPC' });
    const watcher = Object.assign(new EventEmitter(), { listener, close() { watchers.delete(key); } });
    watchers.set(key, watcher);
    return watcher as unknown as fs.FSWatcher;
  };
  let checks = 0;
  const watch = new PaperWatch({ check: async () => String(++checks), perFolder: false, watch: fakeWatch, debounceMs: 20, intervalMs: 20, fallbackMs: 40, log: () => {} });
  try {
    await watch.lease('paper', worktree);
    assert.ok(watchers.has(commonDir), 'common Git directory is watched when info is initially absent');
    assert.ok(!watchers.has(infoDir));
    fs.mkdirSync(infoDir, { recursive: true });
    fs.writeFileSync(path.join(infoDir, 'exclude'), 'appendix.tex\n');
    watchers.get(commonDir)!.listener('rename', 'info');
    await until(() => watchers.has(infoDir) && checks >= 1);
    const before = checks;
    watchers.get(infoDir)!.listener('change', 'exclude');
    await until(() => checks > before);
    watch.forget('paper');
    // A synchronous ENOSPC while attaching the shared info watcher triggers fallback polling.
    failInfo = true;
    await watch.lease('paper', worktree);
    assert.equal(watch.generation(worktree), undefined);
    const polled = checks;
    await until(() => checks > polled);
  } finally {
    watch.close();
    fs.rmSync(worktree, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    repo.close();
  }
});
