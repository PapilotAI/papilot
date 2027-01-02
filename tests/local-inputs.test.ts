import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Changes } from '../src/server/changes.ts';
import { Manuscripts, ignoredPaths, workingTree } from '../src/server/manuscript.ts';
import { PaperWatch } from '../src/server/paper-watch.ts';
import { repositoryFiles } from '../src/server/repository-files.ts';
import { PdfDocument } from '../engine/src/render/pdf.ts';
import { localInputs, readLookedFor, resolveLocalInputs, searchTraced, writeLookedFor } from '../engine/src/core/local-inputs.ts';
import { loadProject } from '../engine/src/core/config.ts';
import { realPath } from '../engine/src/core/files.ts';
import { Repo } from '../engine/src/core/git.ts';
import { which } from '../engine/src/core/process.ts';

// Builds find the ignored files they read only where TeX reports its file
// searches (TeX Live).
const tex = Boolean(which('latexmk') && which('pdflatex')) && await searchTraced();

function paper(main: string, ignore: string) {
  const base = realPath(fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-local-inputs-'))), root = path.join(base, 'paper');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); };
  fs.mkdirSync(root);
  git('init', '-q', '-b', 'main');
  for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@localhost'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git('config', key, value);
  write('main.tex', main); write('.gitignore', ignore);
  git('add', '.'); git('commit', '-qm', 'Paper');
  return { root, git, write, close: () => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) };
}
function text(pdf: string) {
  const document = new PdfDocument(pdf);
  try { return Array.from({ length: document.length }, (_, page) => document.page(page).text()).join('\n').replace(/\s+/g, ' '); }
  finally { document.close(); }
}
async function until(condition: () => boolean | Promise<boolean>, timeout = 20000) {
  const end = Date.now() + timeout;
  while (!(await condition())) {
    if (Date.now() > end) throw new Error('Timed out waiting.');
    await sleep(25);
  }
}

test('the manuscript compiles with the ignored files it reads, and again when one changes', { skip: !tex && 'needs latexmk and a TeX that reports its file searches', timeout: 300000 }, async () => {
  const fixture = paper('\\documentclass{article}\n\\begin{document}\nValue \\input{gen/numbers} \\InputIfFileExists{gen/extra}{}{}\n\\end{document}\n', 'gen/\n'), { root } = fixture;
  const manuscripts = new Manuscripts();
  let checks = 0;
  const watch = new PaperWatch({ check: (folder, git) => { checks++; return manuscripts.observe(folder, git); }, ignored: ignoredPaths, debounceMs: 50, intervalMs: 100 });
  manuscripts.watching = folder => watch.generation(folder);
  manuscripts.expecting = (folder, files) => watch.expect(folder, files);
  const changes: string[] = [];
  watch.on('change', id => changes.push(id));
  const settled = async () => {
    for (;;) {
      const { build } = await manuscripts.state('paper', root);
      if (build.status !== 'building') return build;
      await sleep(50);
    }
  };
  const shown = () => text(manuscripts.cachedBuild('paper')!.pdf!);
  const kinds = async (kind: string) => (await manuscripts.problems('paper')).problems.filter(problem => problem.kind === kind).map(problem => problem.key);
  try {
    fixture.write('gen/numbers.tex', 'ALPHA');
    fixture.write('gen/unrelated.tex', 'Nothing reads this.');
    await watch.lease('paper', root);
    const first = await settled();
    assert.equal(first.status, 'ready', first.error);
    assert.equal(first.current, true);
    assert.match(shown(), /Value ALPHA/);
    // The file tree and the build say which ignored files the PDF shows.
    assert.deepEqual([...manuscripts.localFiles('paper')], ['gen/numbers.tex']);
    assert.deepEqual(await kinds('local-file'), ['gen/numbers.tex']);
    assert.deepEqual(await kinds('unsettled'), []);
    const listed = await repositoryFiles(root, 'main.tex', manuscripts.localFiles('paper'));
    assert.deepEqual(listed.filter(file => file.path.startsWith('gen/')), [{ path: 'gen/numbers.tex', local: true }]);
    // Reviews and comparisons compile with the ignored files among these names.
    assert.ok(readLookedFor(loadProject(root)).includes('gen/numbers.tex'));
    assert.ok(readLookedFor(loadProject(root)).includes('gen/extra.tex'), 'a file looked for in vain is named too');

    // Once Papilot knows what Git ignores, its watcher leaves such files
    // out, except those the build looked for.
    const ignoring = () => Boolean((watch as unknown as { papers: Map<string, { ignored: unknown }> }).papers.get('paper')?.ignored);
    for (let edit = 0; !ignoring(); edit++) {
      const seen = checks;
      fixture.write('gen/unrelated.tex', `Edit ${edit}.`);
      await until(() => checks > seen || ignoring());
      await sleep(150);
    }
    assert.equal((await manuscripts.isBuildCurrent('paper', root)).current, true);
    const before = changes.length;
    fixture.write('gen/numbers.tex', 'BETA');
    await until(() => changes.length > before);
    assert.equal((await manuscripts.isBuildCurrent('paper', root)).current, false);
    const second = await settled();
    assert.equal(second.status, 'ready', second.error);
    assert.equal(second.tree, first.tree, 'no revision holds the file');
    assert.notEqual(second.key, first.key);
    assert.match(shown(), /Value BETA/);

    // A file the build looked for in vain is compiled with once it is there,
    // also by a comparison made before the next preview: its side of the
    // working tree is the PDF that preview then shows.
    fixture.write('gen/extra.tex', 'GAMMA');
    const early = await manuscripts.compareVersion('paper', root, 'HEAD');
    assert.match(text(manuscripts.pdf('paper', early.currentKey)), /Value BETA GAMMA/);
    await until(async () => !(await manuscripts.isBuildCurrent('paper', root)).current);
    const third = await settled();
    assert.equal(third.key, early.currentKey);
    assert.match(shown(), /Value BETA GAMMA/);
    assert.deepEqual([...manuscripts.localFiles('paper')].sort(), ['gen/extra.tex', 'gen/numbers.tex']);

    // A version is compared with the very PDF the manuscript shows.
    const comparison = await manuscripts.compareVersion('paper', root, 'HEAD');
    assert.equal(comparison.currentKey, third.key);
    await manuscripts.checkComparisonNote('paper', root, comparison.currentKey, comparison.currentTree, 'main.tex');
    fixture.write('gen/extra.tex', 'DELTA');
    await assert.rejects(manuscripts.checkComparisonNote('paper', root, comparison.currentKey, comparison.currentTree, 'main.tex'), /draft has changed/);
    const fourth = await settled();
    assert.match(shown(), /Value BETA DELTA/);

    // Another process starts from the names the last build looked for: its
    // first build is that build, not one without the ignored files.
    const restarted = new Manuscripts();
    try {
      let build = (await restarted.state('paper', root)).build;
      while (build.status === 'building') { await sleep(50); build = (await restarted.state('paper', root)).build; }
      assert.equal(build.key, fourth.key);
    } finally { restarted.forgetProject('paper'); }
  } finally {
    watch.close();
    manuscripts.forgetProject('paper');
    fixture.close();
  }
});

test('a visual draft discovers its own ignored inputs without changing the saved preview', { skip: !tex && 'needs latexmk and a TeX that reports its file searches', timeout: 180000 }, async () => {
  const original = '\\documentclass{article}\n\\begin{document}\nOriginal.\n\\end{document}\n';
  const edited = original.replace('Original.', 'Draft \\input{gen/value}');
  const fixture = paper(original, 'gen/\n'), { root } = fixture;
  const manuscripts = new Manuscripts();
  const settle = async () => {
    let { build } = await manuscripts.state('paper', root);
    while (build.status === 'building') { await sleep(50); build = (await manuscripts.state('paper', root)).build; }
    assert.equal(build.status, 'ready', build.error);
    return build.key;
  };
  const preview = async (source: string) => {
    const draft = await manuscripts.previewDraft('paper', root, 'main.tex', { 'main.tex': Buffer.from(source) }, new AbortController().signal);
    assert.ok(draft.key);
    return draft.key;
  };
  try {
    fixture.write('gen/value.tex', 'ALPHA');
    const saved = await settle();
    assert.equal(await preview(original), saved, 'undoing an edit restores the saved build');
    const first = await preview(edited);
    assert.match(text(manuscripts.pdf('paper', first)), /Draft ALPHA/);
    fixture.write('gen/value.tex', 'BETA');
    const second = await preview(edited);
    assert.notEqual(first, second);
    assert.match(text(manuscripts.pdf('paper', second)), /Draft BETA/);
    assert.equal(manuscripts.currentKey('paper'), saved);
    assert.deepEqual([...manuscripts.localFiles('paper')], []);
    assert.ok(!readLookedFor(loadProject(root)).includes('gen/value.tex'));
    assert.equal(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), original);
    fixture.write('main.tex', edited);
    await manuscripts.written('paper', root);
    assert.equal(await settle(), second, 'save compiles with the same inputs as the draft');
  } finally {
    manuscripts.forgetProject('paper');
    fixture.close();
  }
});

test('a paper without ignored files compiles once, and one that never agrees with its files says so', { skip: !tex && 'needs latexmk and a TeX that reports its file searches', timeout: 300000 }, async () => {
  // With state.tex in place the document rewrites it, so it is the build's
  // own product; without it the document looks for the author's.
  const plain = paper('\\documentclass{article}\n\\begin{document}\nPlain.\n\\end{document}\n', '*.aux\n');
  const wavering = paper('\\documentclass{article}\n\\IfFileExists{state.tex}{\\begin{filecontents*}[overwrite]{state.tex}\nWritten.\n\\end{filecontents*}}{}\n\\begin{document}\nText.\n\\end{document}\n', 'state.tex\n');
  const manuscripts = new Manuscripts();
  const settled = async (id: string, root: string) => {
    for (;;) {
      const { build } = await manuscripts.state(id, root);
      if (build.status !== 'building') return build;
      await sleep(50);
    }
  };
  const folders = (root: string) => fs.readdirSync(path.join(root, '.git/papilot/cache/builds'), { withFileTypes: true }).filter(entry => entry.isDirectory()).length;
  try {
    const build = await settled('plain', plain.root);
    assert.equal(build.status, 'ready', build.error);
    assert.equal(folders(plain.root), 1, 'one compilation');
    assert.deepEqual((await manuscripts.problems('plain')).problems.filter(problem => problem.kind === 'local-file' || problem.kind === 'unsettled'), []);
    assert.deepEqual([...manuscripts.localFiles('plain')], []);

    wavering.write('state.tex', 'The author\'s own.');
    const unsettled = await settled('wavering', wavering.root);
    assert.equal(unsettled.status, 'ready', unsettled.error);
    const problems = (await manuscripts.problems('wavering')).problems;
    assert.equal(problems.filter(problem => problem.kind === 'unsettled').length, 1);
    assert.equal(unsettled.problems?.warnings, 1, 'the warning is counted');
    // It names no files for reviews and comparisons, and does not compile again by itself.
    assert.deepEqual(readLookedFor(loadProject(wavering.root)), []);
    const compiled = folders(wavering.root);
    assert.equal((await settled('wavering', wavering.root)).key, unsettled.key);
    assert.equal(folders(wavering.root), compiled);
  } finally {
    manuscripts.forgetProject('plain'); manuscripts.forgetProject('wavering');
    plain.close(); wavering.close();
  }
});

test('a paper whose ignored file cannot be read fails until it can be, and compiles then without an edit', { skip: !tex && 'needs latexmk and a TeX that reports its file searches', timeout: 300000 }, async t => {
  const fixture = paper('\\documentclass{article}\n\\begin{document}\nValue \\input{numbers}.\n\\end{document}\n', 'numbers.tex\n'), { root } = fixture;
  const manuscripts = new Manuscripts(), builds = (manuscripts as unknown as { builds: Map<string, object> }).builds, lstat = fs.promises.lstat, numbers = path.join(root, 'numbers.tex');
  let watched: string[] = [];
  manuscripts.expecting = (_folder, files) => { watched = [...files]; };
  const settled = async () => {
    for (;;) {
      const { build } = await manuscripts.state('paper', root);
      if (build.status !== 'building') return build;
      await sleep(50);
    }
  };
  const unreadable = () => t.mock.method(fs.promises, 'lstat', ((file: Parameters<typeof lstat>[0], ...rest: []) =>
    String(file) === numbers ? Promise.reject(Object.assign(new Error('Too many open files.'), { code: 'EMFILE' })) : lstat(file, ...rest)) as typeof lstat);
  // The failed build stays the folder's: reading the folder again compiles nothing.
  const stays = async (failed: Awaited<ReturnType<typeof settled>>) => {
    const kept = builds.get('paper');
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error, '“numbers.tex”, which the paper is compiled with, could not be read (EMFILE).');
    assert.equal((await manuscripts.state('paper', root)).build.failureId, failed.failureId);
    assert.equal((await manuscripts.runBuild('paper', root, { wait: true }))?.status, 'failed');
    assert.equal(builds.get('paper'), kept);
  };
  try {
    fixture.write('numbers.tex', 'ALPHA');
    // The paper's first build finds that it reads the file, which cannot be looked at.
    let failing = unreadable();
    await stays(await settled());
    assert.ok(watched.includes('numbers.tex'), 'the watcher reports the file from now on');
    const seen = await manuscripts.observe(root, false);
    assert.equal(await manuscripts.observe(root, false), seen);
    // It can be read again: the watcher has something to tell, and the next
    // read of the folder compiles, though no file was edited.
    failing.mock.restore();
    assert.notEqual(await manuscripts.observe(root, false), seen);
    const ready = await settled();
    assert.equal(ready.status, 'ready', ready.error);
    assert.match(text(manuscripts.cachedBuild('paper')!.pdf!), /Value ALPHA/);
    assert.deepEqual([...manuscripts.localFiles('paper')], ['numbers.tex']);
    // The same of a file the paper was compiled with before.
    failing = unreadable();
    await stays(await settled());
    failing.mock.restore();
    const again = await settled();
    assert.equal(again.status, 'ready', again.error);
    assert.equal(again.key, ready.key);

    // With a watcher that has nothing to report, what was read before is
    // the folder's, until a request that waits for the build reads again.
    manuscripts.watching = () => 1;
    await manuscripts.observe(root, false);
    failing = unreadable();
    assert.equal((await manuscripts.state('paper', root)).build.status, 'ready');
    assert.equal((await manuscripts.runBuild('paper', root, { wait: true }))?.status, 'failed');
    await stays((await manuscripts.state('paper', root)).build);
    failing.mock.restore();
    const reread = await settled();
    assert.equal(reread.status, 'ready', reread.error);
    assert.equal(reread.key, ready.key);
    // A build that failed for the file asks again whatever was read before:
    // here the folder is compiled without having been read first.
    await manuscripts.observe(root, false);
    failing = unreadable();
    (manuscripts as unknown as { start: (...args: unknown[]) => unknown }).start('paper', root, reread.tree, builds.get('paper'));
    await until(() => (builds.get('paper') as { status: string }).status === 'failed');
    const unread = builds.get('paper');
    await stays(await settled());
    assert.equal(builds.get('paper'), unread, 'not compiled again');
    failing.mock.restore();
    assert.equal((await settled()).key, ready.key);
    manuscripts.watching = undefined;

    // A copy of the file that cannot be written is no change of the file:
    // the build fails with what the copy failed with, and stays the folder's.
    fixture.write('numbers.tex', 'BETA');
    const open = fs.promises.open;
    let refused = 0;
    const full = t.mock.method(fs.promises, 'open', ((file: Parameters<typeof open>[0], flags: Parameters<typeof open>[1], ...rest: []) =>
      flags === 'wx' && String(file).endsWith(path.sep + 'numbers.tex') ? (refused++, Promise.reject(Object.assign(new Error('The disk is full.'), { code: 'ENOSPC' }))) : open(file, flags, ...rest)) as typeof open);
    const unwritten = await settled(), kept = builds.get('paper');
    assert.equal(unwritten.status, 'failed');
    assert.equal(unwritten.error, 'The disk is full.');
    assert.equal(refused, 1, 'compiled once, not started over');
    assert.equal((await manuscripts.state('paper', root)).build.failureId, unwritten.failureId);
    assert.equal((await manuscripts.runBuild('paper', root, { wait: true }))?.status, 'failed');
    assert.equal(builds.get('paper'), kept);
    assert.equal(refused, 1);
    full.mock.restore();
    let build = (await manuscripts.state('paper', root, true)).build;
    while (build.status === 'building') { await sleep(50); build = (await manuscripts.state('paper', root)).build; }
    assert.equal(build.status, 'ready', build.error);
    assert.match(text(manuscripts.cachedBuild('paper')!.pdf!), /Value BETA/);
  } finally {
    manuscripts.forgetProject('paper');
    fixture.close();
  }
});

test('history and uncommitted comparisons discover files unique to either side, before the first preview', { skip: !tex, timeout: 300000 }, async () => {
  const body = (name: string) => `\\documentclass{article}\n\\begin{document}\nValue \\input{${name}}.\n\\end{document}\n`;
  const fixture = paper(body('previous'), 'previous.tex\ncurrent.tex\n'), { root } = fixture;
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-local-history-')), changes = new Changes(state), manuscripts = new Manuscripts();
  try {
    fixture.write('previous.tex', 'ALPHA');
    fixture.write('current.tex', 'BETA');
    fixture.write('main.tex', body('current'));
    const version = fixture.git('rev-parse', 'HEAD');
    const pair = await manuscripts.compareVersion('p', root, version);
    assert.match(text(manuscripts.versionPdf('p', root, version, pair.oldKey)), /ALPHA/);
    assert.match(text(manuscripts.pdf('p', pair.currentKey)), /BETA/);
    await manuscripts.checkComparisonNote('p', root, pair.currentKey, pair.currentTree, 'main.tex');
    const first = await changes.buildForCli('p', root, true);
    assert.equal(first.state, 'ready', first.error);
    assert.match(text(changes.pdf('p', first.round!, true)!), /ALPHA/);
    assert.match(text(changes.pdf('p', first.round!)!), /BETA/);
    const shown = await manuscripts.runBuild('p', root, { wait: true });
    assert.equal(shown?.key, pair.currentKey);
    fixture.write('previous.tex', 'OMEGA');
    const updated = await manuscripts.compareVersion('p', root, version);
    assert.match(text(manuscripts.versionPdf('p', root, version, updated.oldKey)), /OMEGA/);
    assert.equal(updated.currentKey, pair.currentKey);
    const second = await changes.buildForCli('p', root, true);
    assert.match(text(changes.pdf('p', second.round!, true)!), /OMEGA/);
  } finally {
    manuscripts.forgetProject('p');
    fixture.close(); fs.rmSync(state, { recursive: true, force: true });
  }
});

test('a round’s whole paper compiles with the ignored files the round was built with', { skip: !tex && 'needs latexmk and a TeX that reports its file searches', timeout: 300000 }, async t => {
  const { fullPaperPdf, nextPaperPass, paperBuildPdf } = await import('../src/server/pdf.ts');
  const fixture = paper('\\documentclass{article}\n\\begin{document}\nValue \\InputIfFileExists{numbers}{}{NONE}.\n\\end{document}\n', 'numbers.tex\n'), { root } = fixture;
  try {
    fixture.write('numbers.tex', 'ALPHA');
    const revision = fixture.git('rev-parse', 'HEAD'), locals = (await resolveLocalInputs(new Repo(root), loadProject(root), ['numbers.tex'])).files;
    assert.equal(locals.length, 1);
    // What the review engine says of each round: its own build compiled a
    // chapter, so the whole paper compiles here.
    const round = (number: number, more: object) => [number, { before: revision, after: revision, build: { key: String(number).repeat(32), targets: ['chapter'] }, builds: [String(number).repeat(32)], ...more }] as const;
    const rounds = new Map<number, object>([
      round(1, { locals }),
      // A round from before ignored files were compiled with.
      round(2, {}),
      round(3, { locals: [{ path: 'numbers.tex', hash: '0'.repeat(64) }] }),
      // Rounds still rendering, which have no build of their own yet.
      [4, { before: revision, after: revision, locals }],
      [5, { before: revision, after: revision }],
    ]);
    const connect = async () => ({ get: async <T>(route: string) => rounds.get(Number(route.split('/').at(-1))) as T });
    const whole = await fullPaperPdf(connect, root, 'task', 1, 'after');
    assert.match(text(whole), /Value ALPHA\b/);
    const shown = await nextPaperPass(connect, root, 'task', 1, 0, 0);
    assert.equal(shown.pass, null, 'the complete PDF is the one already compiled');
    assert.equal(await paperBuildPdf(connect, root, 'task', 1, shown.key!), whole);
    assert.match(text(await fullPaperPdf(connect, root, 'task', 2, 'after')), /Value NONE\b/);
    // The same version with other ignored files is another paper, also
    // before a round has a build to know it by.
    assert.match(text(await fullPaperPdf(connect, root, 'task', 4, 'after')), /Value ALPHA\b/);
    assert.match(text(await fullPaperPdf(connect, root, 'task', 5, 'after')), /Value NONE\b/);
    // The file is no longer what the third round was built with.
    await assert.rejects(fullPaperPdf(connect, root, 'task', 3, 'after'), /^Error: “numbers\.tex”, which the paper is compiled with, changed after this round was built\. Publish again to see the whole paper with it\.$/);
    fixture.write('numbers.tex', 'OMEGA');
    assert.match(text(await fullPaperPdf(connect, root, 'task', 1, 'after')), /Value ALPHA\b/, 'the paper compiled for the round stays');
    // A file that is what the round was built with, and whose copy cannot be
    // written: that is what the round is told, not that the file changed.
    rounds.set(6, { before: revision, after: revision, locals: (await resolveLocalInputs(new Repo(root), loadProject(root), ['numbers.tex'])).files });
    await assert.rejects(paperBuildPdf(connect, root, 'task', 6, shown.key!), { statusCode: 404 }, 'a full build of the same tree with another figure belongs to another round');
    const open = fs.promises.open;
    t.mock.method(fs.promises, 'open', ((file: Parameters<typeof open>[0], flags: Parameters<typeof open>[1], ...rest: []) =>
      flags === 'wx' && String(file).endsWith(path.sep + 'numbers.tex') ? Promise.reject(Object.assign(new Error('The disk is full.'), { code: 'ENOSPC' })) : open(file, flags, ...rest)) as typeof open);
    await assert.rejects(fullPaperPdf(connect, root, 'task', 6, 'after'), /^Error: The disk is full\.$/);
  } finally { fixture.close(); }
});

test('a round built with no ignored files is not the same paper as one from before they were compiled with', { skip: !tex && 'needs latexmk and a TeX that reports its file searches', timeout: 300000 }, async () => {
  const { fullPaperPdf, nextPaperPass, paperBuildPdf } = await import('../src/server/pdf.ts');
  const fixture = paper('\\documentclass{article}\n\\begin{document}\n\\IfFileExists{main.flag}{STALEFLAG}{FRESH}.\n\\end{document}\n', 'build/\n'), { root } = fixture;
  try {
    // What the author's own compilation left in its output folder.
    fixture.write('build/main.fdb_latexmk', '# Fdb version 4\n');
    fixture.write('build/main.flag', '');
    const revision = fixture.git('rev-parse', 'HEAD');
    // Two rounds of one version that are still rendering: neither has a build to be known by.
    const rounds = new Map<number, object>([[1, { before: revision, after: revision }], [2, { before: revision, after: revision, locals: [] }]]);
    const connect = async () => ({ get: async <T>(route: string) => rounds.get(Number(route.split('/').at(-1))) as T });
    // The earlier one compiles as it always did, from what the author's folder has.
    assert.match(text(await fullPaperPdf(connect, root, 'task', 1, 'after')), /STALEFLAG/);
    assert.match(text(await fullPaperPdf(connect, root, 'task', 2, 'after')), /FRESH/);
    const legacy = await nextPaperPass(connect, root, 'task', 1, 0, 0);
    await assert.rejects(paperBuildPdf(connect, root, 'task', 2, legacy.key!), { statusCode: 404 });
  } finally { fixture.close(); }
});

// A preview whose compilation is given: what the manuscript does with a
// finished build does not depend on TeX.
function previews(root: string) {
  const manuscripts = new Manuscripts(), project = loadProject(root), folder = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-local-previews-'));
  const start = (session: string, tree: string, name: string, names: string[] = []) => {
    const pdf = path.join(folder, name + '.pdf'), none = localInputs([]);
    fs.writeFileSync(pdf, '');
    fs.writeFileSync(path.join(folder, name + '.log'), '');
    (manuscripts as unknown as { start: (...args: unknown[]) => unknown }).start(session, root, tree, undefined, false, {
      project, pages: [[612, 792]],
      local: { build: { key: name, tree, targets: ['full'], root: folder, cwd: folder, pdf, seconds: 0, warnings: [] }, error: null, locals: none, lookups: null, settled: true, names, current: none.id },
    });
  };
  const builds = (manuscripts as unknown as { builds: Map<string, { status: string }> }).builds;
  return { manuscripts, project, start, builds, ready: (session: string) => until(() => builds.get(session)?.status === 'ready'), close: () => fs.rmSync(folder, { recursive: true, force: true }) };
}

test('of two previews of one document, the one that began last names the files reviews compile with', async t => {
  const fixture = paper('\\documentclass{article}\n\\begin{document}\nText.\n\\end{document}\n', 'gen/\n'), { root } = fixture;
  const { manuscripts, project, start, ready, close } = previews(root);
  try {
    const tree = await workingTree(root), other = manuscripts.session('paper', 'main.tex'), read = fs.promises.readFile;
    // The first preview is held just before it ends, until the second has ended.
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    t.mock.method(fs.promises, 'readFile', (async (file: Parameters<typeof read>[0], ...rest: unknown[]) => {
      if (String(file).endsWith('earlier.log')) await held;
      return (read as (...args: unknown[]) => unknown)(file, ...rest);
    }) as typeof read);
    start('paper', tree, 'earlier', ['gen/old.tex']);
    start(other, tree, 'later', ['gen/new.tex']);
    await ready(other);
    assert.deepEqual(readLookedFor(project), ['gen/new.tex']);
    release();
    await ready('paper');
    assert.deepEqual(readLookedFor(project), ['gen/new.tex'], 'the preview that began first does not put its names back');
    // The next preview of the document names them again.
    start('paper', tree, 'latest', ['gen/newest.tex']);
    await ready('paper');
    assert.deepEqual(readLookedFor(project), ['gen/newest.tex']);
  } finally {
    manuscripts.forgetProject('paper');
    close(); fixture.close();
  }
});

test('a paper removed or replaced while its ignored files are read is not taken for the one that was asked about', async t => {
  const fixture = paper('\\documentclass{article}\n\\begin{document}\nText.\n\\end{document}\n', 'gen/\n'), { root } = fixture;
  const { manuscripts, start, builds, ready, close } = previews(root);
  const reading = manuscripts as unknown as { locals: (...args: unknown[]) => Promise<unknown> }, locals = reading.locals.bind(manuscripts);
  // What happens while the folder's ignored files are read, once.
  const meanwhile = (action: () => void, later = 0) => {
    reading.locals = (...args) => { if (!later--) { reading.locals = locals; action(); } return locals(...args); };
  };
  try {
    const tree = await workingTree(root);
    start('paper', tree, 'first', ['gen/numbers.tex']);
    await ready('paper');
    assert.deepEqual(await manuscripts.isBuildCurrent('paper', root), { current: true, key: manuscripts.cachedBuild('paper')!.key });
    // Another build takes its place: it still carries this PDF, of a folder that has changed.
    meanwhile(() => start('paper', 'another working tree', 'second', ['gen/numbers.tex']));
    assert.equal((await manuscripts.isBuildCurrent('paper', root)).current, false);
    await ready('paper');

    // The paper is removed: a view's request fails, and nothing compiles the paper again.
    start('paper', tree, 'third', ['gen/numbers.tex']);
    await ready('paper');
    meanwhile(() => manuscripts.forgetProject('paper'));
    await assert.rejects(manuscripts.state('paper', root), /^Error: This document was removed or moved\.$/);
    assert.equal(builds.size, 0);
    start('paper', tree, 'fourth', ['gen/numbers.tex']);
    await ready('paper');
    meanwhile(() => manuscripts.forgetProject('paper'));
    assert.equal(await manuscripts.written('paper', root), tree);
    assert.equal(builds.size, 0);
    // The same of a request that waits for the build, once it has read the folder.
    start('paper', tree, 'fifth', ['gen/numbers.tex']);
    await ready('paper');
    meanwhile(() => manuscripts.forgetProject('paper'), 1);
    await assert.rejects(manuscripts.runBuild('paper', root, { wait: true }), /^Error: This document was removed or moved\.$/);
    assert.equal(builds.size, 0);
    // Also when the folder is no longer what the build shows: it is not compiled again.
    start('paper', tree, 'waited', ['gen/numbers.tex']);
    await ready('paper');
    meanwhile(() => { fixture.write('gen/numbers.tex', 'Made meanwhile.'); manuscripts.forgetProject('paper'); }, 1);
    await assert.rejects(manuscripts.runBuild('paper', root, { wait: true }), /^Error: This document was removed or moved\.$/);
    assert.equal(builds.size, 0);
    fs.rmSync(path.join(root, 'gen'), { recursive: true });

    // Nor does reading its files leave anything of it behind: with a watcher,
    // what was read is kept until the watcher reports a change.
    manuscripts.watching = () => 1;
    start('paper', tree, 'sixth', ['gen/numbers.tex']);
    await ready('paper');
    const kept = (manuscripts as unknown as { localsRead: Map<string, unknown> }).localsRead, realpath = fs.promises.realpath;
    await manuscripts.observe(root, false);
    assert.deepEqual([...kept.keys()], ['paper']);
    // Removed while the files are looked at.
    let removed = false;
    meanwhile(() => t.mock.method(fs.promises, 'realpath', ((...args: Parameters<typeof realpath>) => {
      if (!removed) { removed = true; manuscripts.forgetProject('paper'); }
      return realpath(...args);
    }) as typeof realpath));
    await manuscripts.observe(root, false);
    assert.equal(removed, true);
    assert.equal(kept.size, 0);
  } finally {
    manuscripts.forgetProject('paper');
    close(); fixture.close();
  }
});

test('comparison-only inputs stay watched and idle polls reuse their hashes', { skip: !tex }, async () => {
  const fixture = paper('\\documentclass{article}\n\\begin{document}Current.\\end{document}\n', 'old.tex\n');
  const manuscripts = new Manuscripts(), names = ['old.tex'];
  let generation = 1, expected: string[] = [];
  manuscripts.watching = () => generation;
  manuscripts.expecting = (_root, files) => { expected = [...files]; };
  const read = (fresh = false) => manuscripts.comparisonInputs('paper', fixture.root, undefined, fresh, names);
  try {
    fixture.write('old.tex', 'First');
    const first = await read();
    assert.deepEqual(expected, names);
    assert.equal(first.files.length, 1);
    assert.equal(await read(), first, 'the watcher has reported no changes');
    fixture.write('old.tex', 'Second');
    generation++;
    const next = await read();
    assert.notEqual(next.id, first.id);
    fixture.write('old.tex', 'Third');
    assert.notEqual((await read(true)).id, next.id, 'fresh requests do not wait for the watcher');
    manuscripts.forgetProject('paper');
    assert.deepEqual(expected, []);
  } finally { fixture.close(); }
});

test('uncommitted changes are compared with the ignored files the manuscript has, and again when one is made again', { skip: !tex && 'needs latexmk and a TeX that reports its file searches', timeout: 300000 }, async t => {
  const body = (word: string) => `\\documentclass{article}\n\\begin{document}\nValue \\InputIfFileExists{numbers}{}{NONE}. ${word} text.\n\\end{document}\n`;
  const fixture = paper(body('Original'), 'numbers.tex\n'), { root } = fixture;
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-local-changes-')), changes = new Changes(state), manuscripts = new Manuscripts();
  const nextRound = async (after: number) => {
    for (;;) {
      const page = await changes.state('p', root, 'token');
      assert.notEqual(page.state, 'build_failed', JSON.stringify(page.job));
      if (page.latest! > after && page.state !== 'building') return changes.detail('p', page.latest!);
      await sleep(250);
    }
  };
  const sides = (round: number) => [text(changes.pdf('p', round, true)!), text(changes.pdf('p', round)!)];
  try {
    fixture.write('numbers.tex', 'ALPHA');
    // The manuscript has compiled: the names it looked for are the document's.
    writeLookedFor(loadProject(root), ['numbers.tex']);
    fixture.write('main.tex', body('Revised'));
    const first = await nextRound(0);
    assert.match(sides(first.round)[0], /Value ALPHA . Original text/);
    assert.match(sides(first.round)[1], /Value ALPHA . Revised text/);
    // No revision holds the file: only its content tells the comparison is out of date.
    fixture.write('numbers.tex', 'OMEGA');
    const second = await nextRound(first.round);
    assert.match(sides(second.round)[0], /Value OMEGA . Original text/);
    assert.match(sides(second.round)[1], /Value OMEGA . Revised text/);
    assert.match(sides(first.round)[1], /Value ALPHA . Revised text/, 'the earlier comparison stays as it was');

    // A file that could not be read while it was copied fails the
    // comparison, which says nothing of the folder as it is: the same
    // folder is compared again when next asked for.
    const open = fs.promises.open, numbers = path.join(root, 'numbers.tex');
    // The next copy of the file fails, once: the file cannot be read, or it
    // has other content than was read before.
    type Failure = 'unreadable' | 'changed';
    let next: Failure | null = null, copying: Failure | null = null;
    const failed: Failure[] = [];
    // Copies of the file wait here while a test holds them.
    let held: Promise<void> | null = null, holding = 0;
    t.mock.method(fs.promises, 'open', (async (file: Parameters<typeof open>[0], flags: Parameters<typeof open>[1], ...rest: []) => {
      if (flags === 'wx' && String(file).endsWith(path.sep + 'numbers.tex')) {
        if (next) { copying = next; next = null; }
        if (held) { holding++; await held; }
      }
      const handle = await open(file, flags, ...rest);
      if (String(file) === numbers) {
        const read = handle.read.bind(handle) as (...args: unknown[]) => Promise<{ bytesRead: number; buffer: Buffer }>;
        handle.read = (async (...args: unknown[]) => {
          const kind = copying;
          if (!kind) return read(...args);
          copying = null; failed.push(kind);
          if (kind === 'unreadable') throw Object.assign(new Error('Input/output error.'), { code: 'EIO' });
          const result = await read(...args);
          result.buffer[0] ^= 1;
          return result;
        }) as unknown as typeof handle.read;
      }
      return handle;
    }) as typeof open);
    next = 'unreadable';
    fixture.write('main.tex', body('Edited'));
    const third = await nextRound(second.round);
    assert.deepEqual(failed, ['unreadable']);
    assert.match(sides(third.round)[1], /Value OMEGA . Edited text/);
    // Only three comparisons are kept. The folder of the oldest cannot be
    // removed when the next one takes its place, as while a file in it is
    // open: that takes nothing from the new comparison.
    const folder = (round: number) => path.join(state, 'p', String(round)), folders = () => fs.readdirSync(path.join(state, 'p')).map(Number).sort((a, b) => a - b);
    const rm = fs.rm, rmSync = fs.rmSync, removed: string[] = [], stuck = folder(first.round);
    const busy = () => Object.assign(new Error('The folder is in use.'), { code: 'EBUSY' });
    t.mock.method(fs, 'rmSync', ((target: fs.PathLike, options?: fs.RmOptions) => {
      removed.push(String(target));
      if (String(target) === stuck) throw busy();
      return rmSync(target, options);
    }) as typeof fs.rmSync);
    t.mock.method(fs, 'rm', ((target: fs.PathLike, ...rest: unknown[]) => {
      removed.push(String(target));
      if (String(target) === stuck) return (rest.at(-1) as (error: Error | null) => void)(busy());
      return (rm as (...args: unknown[]) => void)(target, ...rest);
    }) as typeof fs.rm);
    next = 'changed';
    fixture.write('main.tex', body('Corrected'));
    const fourth = await nextRound(third.round);
    assert.deepEqual(failed, ['unreadable', 'changed']);
    assert.match(sides(fourth.round)[1], /Value OMEGA . Corrected text/);
    assert.ok(removed.includes(stuck), 'the oldest comparison was to go');
    // Its folder was cleared before it was built, and not again.
    assert.ok(removed.lastIndexOf(folder(fourth.round)) < removed.indexOf(stuck), 'the new comparison stays');
    assert.ok(fs.existsSync(path.join(folder(fourth.round), 'round.json')));
    assert.equal((await changes.state('p', root, 'token')).state, 'reviewing');

    // A comparison of the folder with another file fails. Once the folder is
    // again what the latest comparison shows, that failure is not about it.
    const pollUntil = async (done: (state: string) => boolean) => {
      for (let tries = 0; ; tries++) {
        const page = await changes.state('p', root, 'token');
        if (done(page.state)) return page;
        assert.ok(tries < 480, 'the comparison settles');
        await sleep(250);
      }
    };
    fixture.write('numbers.tex', '\\input{a-file-there-is-not}');
    await pollUntil(state => state === 'build_failed');
    fixture.write('numbers.tex', 'OMEGA');
    const restored = await pollUntil(state => state !== 'build_failed');
    assert.equal(restored.state, 'reviewing');
    assert.equal(restored.latest, fourth.round);
    assert.equal(restored.job, null);

    // A request that waits for the comparison of the folder as it is does
    // not wait behind one of the folder as it was, which fails. That one is
    // held while it copies the file, until the request has met it.
    let release = () => {};
    held = new Promise(resolve => { release = resolve; });
    fixture.write('numbers.tex', '\\input{a-file-there-is-not}');
    await changes.buildForCli('p', root);
    await until(() => holding > 0, 120000);
    const comparison = (changes as unknown as { comparisons: Map<string, { job: { key: string; status: string } | null }> }).comparisons.get('p')!, earlier = comparison.job!;
    assert.equal(earlier.status, 'running');
    fixture.write('numbers.tex', 'SIGMA');
    // It asks for its comparison once, finds the earlier one under way, and waits.
    const schedule = t.mock.method(changes as unknown as { schedule: (...args: unknown[]) => void }, 'schedule');
    const waiting = changes.buildForCli('p', root, true);
    await until(() => schedule.mock.callCount() > 0);
    assert.equal(comparison.job, earlier);
    assert.equal(earlier.status, 'running');
    held = null; release();
    const waited = await waiting;
    assert.equal(earlier.status, 'failed');
    assert.equal(waited.state, 'ready');
    assert.match(sides(waited.round!)[1], /Value SIGMA . Corrected text/);

    // Such a request reads the ignored files as they are, also where the
    // manuscript's preview takes them as last read: the folder's watcher
    // has reported nothing since.
    manuscripts.watching = () => 1;
    changes.localInputs = (...args) => manuscripts.comparisonInputs(...args);
    await until(async () => (await manuscripts.state('p', root)).build.status !== 'building', 120000);
    const shown = (await manuscripts.state('p', root)).build;
    assert.equal(shown.status, 'ready', shown.error);
    assert.equal((await changes.buildForCli('p', root, true)).round, waited.round);
    fixture.write('numbers.tex', 'TAU');
    const fresh = await changes.buildForCli('p', root, true);
    assert.equal(fresh.state, 'ready');
    assert.match(sides(fresh.round!)[1], /Value TAU . Corrected text/);
    // Nothing is left of the comparisons that failed, nor of the older ones
    // but the one whose folder could not be removed.
    assert.deepEqual(folders(), [first.round, fourth.round, waited.round, fresh.round!]);
  } finally {
    for (let tries = 0; changes.busyForUpdate && tries < 240; tries++) await sleep(500);
    manuscripts.forgetProject('p');
    t.mock.restoreAll();
    fixture.close(); fs.rmSync(state, { recursive: true, force: true });
  }
});