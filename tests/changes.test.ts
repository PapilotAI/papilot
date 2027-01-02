import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Changes, stageLines, stagedLines, unstageLines } from '../src/server/changes.ts';
import { gitCommit, gitDiscard, gitStage, gitStatus } from '../src/server/manuscript.ts';
import { uncommittedFiles } from '../src/commit.ts';
import { opcodes } from '../engine/src/core/diff.ts';
import { PdfDocument } from '../engine/src/render/pdf.ts';

const lines = (...items: string[]) => items.map(item => item + '\n');
const hasTeX = (() => { try { execFileSync('latexmk', ['-v'], { stdio: 'ignore' }); return true; } catch { return false; } })();

test('uncommitted comparisons retain both compiler diagnostics and clear repaired or empty rounds', { skip: !hasTeX && 'needs latexmk' }, async () => {
  const { root, git, commit } = repository();
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-changes-state-')), changes = new Changes(state);
  const main = path.join(root, 'main.tex');
  const paper = (body: string) => `\\documentclass{article}\n\\begin{document}\n${body}\n\\end{document}\n`;
  const baseline = paper('Original text. \\PackageError{fixture}{Baseline diagnostic}{}');
  const nextRound = async (after: number) => {
    for (let tries = 0; tries < 240; tries++) {
      const page = await changes.state('p', root, 'token');
      assert.notEqual(page.state, 'build_failed', JSON.stringify(page.job));
      if (page.latest! > after && page.state !== 'building') return changes.detail('p', page.latest!);
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    throw new Error('Comparison did not finish');
  };
  try {
    fs.writeFileSync(main, baseline); git('add', '.'); commit('Baseline');
    fs.writeFileSync(main, baseline.replace('Original', 'Revised \\undefinedcommand'));
    const first = await nextRound(0);
    assert.match(first.baselineErrors!.join('\n'), /Baseline diagnostic/);
    assert.match(first.revisedErrors!.join('\n'), /Undefined control sequence/);
    assert.match(first.revisedErrors!.join('\n'), /Baseline diagnostic/, 'Shared errors remain on both sides');
    const pdf = new PdfDocument(changes.pdf('p', first.round)!);
    const original = new PdfDocument(changes.pdf('p', first.round, true)!);
    try { assert.match(original.page(0).text(), /Original\s+text/); } finally { original.close(); }
    assert.match(first.pdfBefore!, /version=before$/);
    try { assert.match(pdf.page(0).text(), /Revised\s+text/); } finally { pdf.close(); }
    // The last commit, compiled in full as well, for side by side.
    assert.equal(first.pdfBefore, `/review/p/changes/pdf/${first.round}?version=before`);
    const old = new PdfDocument(changes.pdf('p', first.round, true)!);
    try { assert.match(old.page(0).text(), /Original\s+text/); } finally { old.close(); }

    fs.writeFileSync(main, paper('Repaired text.'));
    const repaired = await nextRound(first.round);
    assert.equal(repaired.revisedErrors, undefined);
    assert.deepEqual(repaired.baselineErrors, first.baselineErrors);
    assert.deepEqual(changes.detail('p', first.round).revisedErrors, first.revisedErrors);
    fs.writeFileSync(main, baseline);
    const empty = await nextRound(repaired.round);
    assert.equal(empty.units.length, 0);
    assert.equal(empty.baselineErrors, undefined);
    assert.equal(empty.revisedErrors, undefined);
  } finally {
    for (let tries = 0; changes.busyForUpdate && tries < 240; tries++) await new Promise(resolve => setTimeout(resolve, 500));
    fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true });
  }
});

function repository() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-changes-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root }).toString().trim();
  git('init', '-q');
  // Papilot's own commits need an identity, which a CI runner lacks.
  for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@localhost'], ['commit.gpgsign', 'false']]) git('config', key, value);
  return { root, git, commit: (message: string) => git('commit', '-qm', message) };
}

// Puts exact text in the index for a tracked file, as a partial `git add -p` would.
function stageText(root: string, file: string, text: string) {
  const sha = execFileSync('git', ['hash-object', '-w', '--no-filters', '--stdin'], { cwd: root, input: text }).toString().trim();
  const mode = execFileSync('git', ['ls-files', '-s', '--', file], { cwd: root }).toString().split(/\s+/)[0] || '100644';
  execFileSync('git', ['update-index', '--add', '--cacheinfo', `${mode},${sha},${file}`], { cwd: root });
}

test('a selection preserves independent staging and refuses overlapping or binary index content', async () => {
  const { root, git, commit } = repository();
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-index-state-'));
  const file = path.join(root, 'paper.md'), changes = new Changes(state, 'paper.md');
  const base = '# Title\n\nThe first paragraph is short.\n\nThe second paragraph is long.\n';
  const second = base.replace('long', 'lengthy'), work = second.replace('short', 'brief');
  const bytes = () => execFileSync('git', ['show', ':paper.md'], { cwd: root });
  try {
    git('config', 'core.autocrlf', 'false');
    fs.writeFileSync(file, base); git('add', '.'); commit('Baseline');
    fs.writeFileSync(file, work);
    let page = await changes.state('p', root, 'token');
    for (let i = 0; i < 240 && page.state === 'building'; i++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      page = await changes.state('p', root, 'token');
    }
    assert.equal(page.state, 'reviewing');
    const round = page.latest!, units = changes.detail('p', round).units;
    assert.equal(units.length, 2);
    const act = (action: 'stage' | 'unstage' | 'revert') => changes.act('p', root, 'token', action, round, [units[0].id]);
    const lock = path.join(root, '.git', 'index.lock');
    fs.writeFileSync(lock, 'Another Git command');
    await assert.rejects(act('stage'), { code: 'EEXIST' });
    assert.equal(fs.readFileSync(lock, 'utf8'), 'Another Git command');
    assert.deepEqual(bytes(), Buffer.from(base));
    fs.rmSync(lock);
    stageText(root, 'paper.md', second);
    await act('stage'); assert.deepEqual(bytes(), Buffer.from(work));
    await act('unstage'); assert.deepEqual(bytes(), Buffer.from(second));
    for (const other of ['replacement\n', '\0*\x07\0', base.replace('short', 'external')]) {
      stageText(root, 'paper.md', other);
      for (const action of ['stage', 'unstage', 'revert'] as const) {
        await assert.rejects(act(action), { statusCode: 409, message: /overlapping staged edits/ });
        assert.deepEqual(bytes(), Buffer.from(other));
        assert.equal(fs.readFileSync(file, 'utf8'), work);
      }
    }
    // A diff against the index can join adjacent words into a single edit.
    for (const action of ['stage', 'unstage', 'revert'] as const) {
      const adjacent = base.replace('is short', action === 'stage' ? 'LOCKED short' : 'LOCKED brief');
      stageText(root, 'paper.md', adjacent);
      await assert.rejects(act(action), { statusCode: 409 });
      assert.deepEqual(bytes(), Buffer.from(adjacent));
      assert.equal(fs.readFileSync(file, 'utf8'), work);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true }); }
});

test('unstaging one change puts back its committed lines without touching the others', () => {
  const head = lines('a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k');
  const work = lines('a', 'B', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'K', 'l');
  // The index replaces b and k and adds l; the first change is committed lines 1–2, the second 10–11.
  assert.deepEqual(unstageLines(head, work, [10, 11], opcodes), lines('a', 'B', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k'));
  assert.deepEqual(unstageLines(head, work, [1, 2], opcodes), lines('a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'K', 'l'));
  // A deletion's change still meets its own difference.
  const removed = lines('a', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k');
  assert.deepEqual(unstageLines(head, removed, [1, 2], opcodes), head);
  assert.deepEqual(unstageLines(head, removed, [5, 6], opcodes), removed);
});

test('Commit all honors an existing Git lock and can create the first index', async () => {
  const { root, git } = repository();
  try {
    const lock = path.join(root, '.git', 'index.lock');
    fs.writeFileSync(path.join(root, 'main.tex'), 'First paper.\n');
    fs.writeFileSync(lock, 'Another operation');
    await assert.rejects(gitCommit(root, 'Initial', ['main.tex']), { code: 'EEXIST' });
    assert.equal(fs.readFileSync(lock, 'utf8'), 'Another operation');
    fs.rmSync(lock);
    await gitCommit(root, 'Initial', ['main.tex']);
    assert.equal(git('show', 'HEAD:main.tex'), 'First paper.');
    assert.equal(git('status', '--porcelain'), '');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a rejected Commit all leaves the author’s staging selection intact', async () => {
  const { root, git, commit } = repository();
  try {
    fs.writeFileSync(path.join(root, 'main.tex'), 'Original.\n');
    git('add', '.'); commit('Initial');
    fs.writeFileSync(path.join(root, 'main.tex'), 'Staged.\nUnstaged.\n');
    stageText(root, 'main.tex', 'Staged.\n');
    fs.writeFileSync(path.join(root, 'new.tex'), 'New.\n');
    const hooks = path.join(root, '.git', 'hooks');
    fs.mkdirSync(hooks, { recursive: true });
    git('config', 'core.hooksPath', hooks);
    fs.writeFileSync(path.join(hooks, 'pre-commit'), '#!/bin/sh\necho "Rejected by hook" >&2\nexit 1\n', { mode: 0o755 });
    const index = path.join(root, '.git', 'index'), before = fs.readFileSync(index);
    await assert.rejects(gitCommit(root, 'Rejected', ['main.tex', 'new.tex']), /Rejected by hook/);
    assert.deepEqual(fs.readFileSync(index), before);
    assert.equal(git('log', '-1', '--format=%s'), 'Initial');
    assert.equal(fs.existsSync(index + '.lock'), false);
    fs.rmSync(path.join(hooks, 'pre-commit'));
    await gitCommit(root, 'Retry', ['main.tex', 'new.tex']);
    assert.equal(git('show', 'HEAD:main.tex'), 'Staged.\nUnstaged.');
    assert.equal(git('status', '--porcelain'), '');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Commit all includes staged deletions and skips new build output just like Uncommitted', async () => {
  const { root, git, commit } = repository();
  try {
    fs.writeFileSync(path.join(root, 'removed.tex'), 'Remove me.\n');
    fs.writeFileSync(path.join(root, 'tracked.bbl'), 'Tracked.\n');
    git('add', '.'); commit('Initial');
    git('rm', '-q', 'removed.tex');
    fs.writeFileSync(path.join(root, 'tracked.bbl'), 'Revised.\n');
    fs.writeFileSync(path.join(root, 'paper.aux'), 'Generated.\n');
    fs.writeFileSync(path.join(root, 'paper.log'), 'Staged output.\n');
    git('add', 'paper.log');
    const all = () => gitCommit(root, 'Commit all', ['removed.tex', 'tracked.bbl', 'paper.aux', 'paper.log']);
    await all();
    assert.equal(git('ls-tree', '-r', '--name-only', 'HEAD'), 'tracked.bbl');
    assert.equal(git('show', 'HEAD:tracked.bbl'), 'Revised.');
    assert.equal(git('diff', '--cached', '--name-only'), 'paper.log');
    assert.equal(git('ls-files', '--others'), 'paper.aux');
    await assert.rejects(all(), /Select at least one/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Commit all preserves staged versions when the working tree matches HEAD', async () => {
  const { root, git, commit } = repository();
  try {
    const write = (file: string, text: string) => fs.writeFileSync(path.join(root, file), text);
    write('main.tex', 'Original.\n'); write('chapter.tex', 'Chapter.\n');
    git('add', '.'); commit('Initial');
    write('main.tex', 'Staged revision.\n'); write('new.tex', 'Staged addition.\n');
    git('add', '.');
    write('main.tex', 'Original.\n'); fs.rmSync(path.join(root, 'new.tex'));
    write('chapter.tex', 'Edited chapter.\n');
    const staged = git('diff', '--cached');
    assert.deepEqual(uncommittedFiles(await gitStatus(root)).map(file => file.path), ['chapter.tex']);
    await gitCommit(root, 'Edit chapter', ['main.tex', 'new.tex', 'chapter.tex']);
    assert.equal(git('show', '--name-only', '--format=', 'HEAD'), 'chapter.tex');
    assert.equal(git('diff', '--cached'), staged);
    assert.equal(git('show', ':main.tex'), 'Staged revision.');
    assert.equal(git('show', ':new.tex'), 'Staged addition.');
    assert.deepEqual(uncommittedFiles(await gitStatus(root)), []);
    await assert.rejects(gitCommit(root, 'Nothing left', ['main.tex', 'new.tex']), /Select at least one/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Commit all preserves unrelated staged edits when a branch names the abbreviated old HEAD', async () => {
  const { root, git, commit } = repository();
  try {
    const aside = path.join(root, 'aside.tex');
    fs.writeFileSync(aside, 'Original.\n'); git('add', '.'); commit('Initial');
    fs.writeFileSync(aside, 'Revised.\n'); git('add', '.'); commit('Revise aside');
    git('branch', git('rev-parse', '--short', 'HEAD'), 'HEAD^');
    stageText(root, 'aside.tex', 'Staged separately.\n');
    fs.writeFileSync(path.join(root, 'main.tex'), 'Paper.\n');
    await gitCommit(root, 'Add paper', ['main.tex']);
    assert.equal(git('show', 'HEAD:aside.tex'), 'Revised.');
    assert.equal(git('show', ':aside.tex'), 'Staged separately.');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Commit all includes a binary file edited again after staging', async () => {
  const { root, git, commit } = repository();
  try {
    const file = path.join(root, 'figure.bin');
    fs.writeFileSync(file, 'original\0'); git('add', '.'); commit('Initial');
    fs.writeFileSync(file, 'staged\0'); git('add', '.');
    fs.writeFileSync(file, 'edited\0');
    assert.deepEqual(uncommittedFiles(await gitStatus(root)).map(file => file.path), ['figure.bin']);
    await gitCommit(root, 'Update figure', ['figure.bin']);
    assert.equal(git('show', 'HEAD:figure.bin'), 'edited\0');
    assert.equal(git('status', '--porcelain'), '');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Commit all completes the index update if installing the copy fails after the commit', async t => {
  const { root, git, commit } = repository();
  try {
    fs.writeFileSync(path.join(root, 'main.tex'), 'Original.\n');
    git('add', '.'); commit('Initial');
    fs.writeFileSync(path.join(root, 'main.tex'), 'Edited.\n');
    fs.writeFileSync(path.join(root, 'aside.tex'), 'Staged separately.\n');
    git('add', 'aside.tex');
    const index = path.join(root, '.git', 'index'), rename = fs.promises.rename;
    let failed = false;
    t.mock.method(fs.promises, 'rename', async (from: string, to: string) => {
      if (to !== index) return rename(from, to);
      failed = true;
      throw new Error('Cannot install index');
    });
    const hash = await gitCommit(root, 'Edit paper', ['main.tex']);
    assert.ok(failed);
    assert.equal(hash, git('rev-parse', '--short', 'HEAD'));
    assert.equal(git('rev-list', '--count', 'HEAD'), '2');
    assert.equal(git('show', ':main.tex'), 'Edited.');
    assert.equal(git('diff', '--cached', '--name-only'), 'aside.tex');
    assert.equal(fs.existsSync(index + '.lock'), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Commit all respects a staged deletion even when an ignored copy remains on disk', async () => {
  const { root, git, commit } = repository();
  try {
    const file = path.join(root, 'local.tex');
    fs.writeFileSync(file, 'Tracked.\n');
    git('add', '.'); commit('Initial');
    git('rm', '--cached', 'local.tex');
    fs.writeFileSync(path.join(root, '.gitignore'), 'local.tex\n');
    fs.writeFileSync(file, 'Private.\n');
    await gitCommit(root, 'Stop tracking local settings', ['local.tex', '.gitignore']);
    assert.equal(git('ls-tree', '--name-only', 'HEAD'), '.gitignore');
    assert.equal(git('ls-files'), '.gitignore');
    assert.equal(fs.readFileSync(file, 'utf8'), 'Private.\n');
    assert.equal(git('status', '--porcelain'), '');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Commit all skips an ignored file recreated at a rename source', async () => {
  const { root, git, commit } = repository();
  try {
    git('config', 'status.renames', 'true');
    const file = path.join(root, 'local.tex');
    fs.writeFileSync(file, 'Example.\n');
    git('add', '.'); commit('Initial');
    git('mv', 'local.tex', 'example.tex');
    fs.writeFileSync(path.join(root, '.gitignore'), 'local.tex\n');
    fs.writeFileSync(file, 'Private.\n');
    await gitCommit(root, 'Publish example', ['example.tex', '.gitignore']);
    assert.equal(git('ls-tree', '--name-only', 'HEAD'), '.gitignore\nexample.tex');
    assert.equal(git('show', 'HEAD:example.tex'), 'Example.');
    assert.equal(fs.readFileSync(file, 'utf8'), 'Private.\n');
    assert.equal(git('status', '--porcelain'), '');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Commit all keeps a staged copy’s source and its separate staged edit', async () => {
  const { root, git, commit } = repository();
  try {
    git('config', 'status.renames', 'copies');
    const source = path.join(root, 'source.tex');
    fs.writeFileSync(source, 'Original.\n'); git('add', '.'); commit('Initial');
    fs.copyFileSync(source, path.join(root, 'copy.tex'));
    fs.writeFileSync(source, 'Staged edit.\n'); git('add', '.');
    fs.writeFileSync(source, 'Original.\n');
    assert.deepEqual(uncommittedFiles(await gitStatus(root)).map(file => [file.status, file.from, file.path]), [['C', 'source.tex', 'copy.tex']]);
    await gitCommit(root, 'Copy source', ['copy.tex']);
    assert.equal(git('show', 'HEAD:copy.tex'), 'Original.');
    assert.equal(git('show', 'HEAD:source.tex'), 'Original.');
    assert.equal(git('show', ':source.tex'), 'Staged edit.');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Commit all skips copied build output but includes edits to the tracked source', async () => {
  const { root, git, commit } = repository();
  try {
    git('config', 'status.renames', 'copies');
    const source = path.join(root, 'old.bbl');
    fs.writeFileSync(source, 'Original.\n'); git('add', '.'); commit('Initial');
    fs.copyFileSync(source, path.join(root, 'paper.bbl'));
    fs.writeFileSync(source, 'Revised.\n'); git('add', '.');
    const status = await gitStatus(root);
    assert.equal(status.files.find(file => file.path === 'paper.bbl')?.status, 'C');
    assert.deepEqual(uncommittedFiles(status).map(file => file.path), ['old.bbl']);
    await gitCommit(root, 'Revise bibliography', ['old.bbl', 'paper.bbl']);
    assert.equal(git('ls-tree', '--name-only', 'HEAD'), 'old.bbl');
    assert.equal(git('show', 'HEAD:old.bbl'), 'Revised.');
    assert.equal(git('show', ':paper.bbl'), 'Original.');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Commit all includes a visible replacement for a staged deletion', async () => {
  const { root, git, commit } = repository();
  try {
    const file = path.join(root, 'local.tex');
    fs.writeFileSync(file, 'Original.\n');
    git('add', '.'); commit('Initial');
    git('rm', '--cached', 'local.tex');
    fs.writeFileSync(file, 'Replacement.\n');
    await gitCommit(root, 'Replace settings', ['local.tex']);
    assert.equal(git('show', 'HEAD:local.tex'), 'Replacement.');
    assert.equal(git('status', '--porcelain'), '');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Commit all replaces a directory with a staged file', async () => {
  const { root, git, commit } = repository();
  try {
    const appendix = path.join(root, 'appendix');
    fs.mkdirSync(appendix);
    fs.writeFileSync(path.join(appendix, 'intro.tex'), 'Introduction.\n');
    git('add', '.'); commit('Initial');
    git('rm', '-q', 'appendix/intro.tex');
    fs.writeFileSync(appendix, 'Single file.\n');
    git('add', 'appendix');
    await gitCommit(root, 'Flatten appendix', ['appendix', 'appendix/intro.tex']);
    assert.equal(git('show', 'HEAD:appendix'), 'Single file.');
    assert.equal(git('status', '--porcelain'), '');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Commit all rejects replacing a directory containing an excluded staged file', async () => {
  const { root, git, commit } = repository();
  try {
    const appendix = path.join(root, 'appendix');
    fs.mkdirSync(appendix);
    fs.writeFileSync(path.join(appendix, 'intro.tex'), 'Introduction.\n');
    git('add', '.'); commit('Initial');
    fs.writeFileSync(path.join(appendix, 'aside.tex'), 'Staged separately.\n');
    git('add', 'appendix/aside.tex');
    fs.rmSync(appendix, { recursive: true });
    fs.writeFileSync(appendix, 'Single file.\n');
    const head = git('rev-parse', 'HEAD'), index = path.join(root, '.git', 'index'), before = fs.readFileSync(index);
    await assert.rejects(gitCommit(root, 'Flatten appendix', ['appendix/intro.tex', 'appendix']), /staged.*appendix\/aside\.tex/);
    assert.equal(git('rev-parse', 'HEAD'), head);
    assert.deepEqual(fs.readFileSync(index), before);
    assert.equal(git('show', ':appendix/aside.tex'), 'Staged separately.');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Commit all preserves excluded staged files when a directory replaces a file', async () => {
  const { root, git, commit } = repository();
  try {
    const appendix = path.join(root, 'appendix');
    fs.writeFileSync(appendix, 'Single file.\n'); git('add', '.'); commit('Initial');
    git('rm', '-q', 'appendix');
    fs.mkdirSync(appendix);
    fs.writeFileSync(path.join(appendix, 'main.tex'), 'Introduction.\n');
    fs.writeFileSync(path.join(appendix, 'aside.tex'), 'Staged separately.\n');
    git('add', 'appendix');
    fs.rmSync(path.join(appendix, 'aside.tex'));
    await gitCommit(root, 'Split appendix', ['appendix', 'appendix/main.tex']);
    assert.equal(git('ls-tree', '-r', '--name-only', 'HEAD'), 'appendix/main.tex');
    assert.equal(git('diff', '--cached', '--name-only'), 'appendix/aside.tex');
    assert.equal(git('show', ':appendix/aside.tex'), 'Staged separately.');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Commit all updates the index for files staged by a pre-commit hook', async () => {
  const { root, git, commit } = repository();
  try {
    fs.writeFileSync(path.join(root, 'version.txt'), '1\n');
    git('add', '.'); commit('Initial');
    fs.writeFileSync(path.join(root, 'main.tex'), 'Paper.\n');
    fs.writeFileSync(path.join(root, 'aside.tex'), 'Staged separately.\n');
    git('add', 'aside.tex');
    const hooks = path.join(root, '.git', 'hooks');
    fs.mkdirSync(hooks, { recursive: true });
    git('config', 'core.hooksPath', hooks);
    fs.writeFileSync(path.join(hooks, 'pre-commit'), '#!/bin/sh\necho 2 > version.txt\ngit add version.txt\n', { mode: 0o755 });
    await gitCommit(root, 'Add paper', ['main.tex']);
    assert.equal(git('show', 'HEAD:version.txt'), '2');
    assert.equal(git('status', '--porcelain'), 'A  aside.tex');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Commit all leaves a staged rename to new build output intact', async () => {
  const { root, git, commit } = repository();
  try {
    fs.writeFileSync(path.join(root, 'old.bbl'), 'Tracked bibliography.\n');
    git('add', '.'); commit('Initial');
    git('mv', 'old.bbl', 'paper.bbl');
    fs.writeFileSync(path.join(root, 'main.tex'), 'New chapter.\n');
    assert.deepEqual(uncommittedFiles(await gitStatus(root)).map(file => file.path), ['main.tex']);
    await gitCommit(root, 'Add chapter', ['main.tex', 'paper.bbl']);
    assert.equal(git('ls-tree', '--name-only', 'HEAD'), 'main.tex\nold.bbl');
    assert.equal(git('diff', '--cached', '--name-status', '--find-renames'), 'R100\told.bbl\tpaper.bbl');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('one change is staged, found staged and unstaged without touching the others', () => {
  const head = lines('a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k');
  const work = lines('a', 'B', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'K', 'l');
  // The working file replaces b and k and adds l; the first change is lines 1–2, the second 10–12.
  const first: [number, number] = [1, 2], second: [number, number] = [10, 12];
  const index = stageLines(head, work, second, opcodes);
  assert.deepEqual(index, lines('a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'K', 'l'));
  assert.equal(stagedLines(index, work, second, opcodes), true);
  assert.equal(stagedLines(index, work, first, opcodes), false);
  assert.deepEqual(unstageLines(head, stageLines(index, work, first, opcodes), [10, 11], opcodes), lines('a', 'B', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k'));
  // A deletion's working range is empty, and still meets its own difference.
  const removed = lines('a', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k');
  assert.equal(stagedLines(head, removed, [1, 1], opcodes), false);
  assert.deepEqual(stageLines(head, removed, [1, 1], opcodes), removed);
});

test('the Git panel stages whole files and commits only what is staged', async () => {
  const { root, git, commit } = repository();
  try {
    fs.writeFileSync(path.join(root, 'main.tex'), 'One.\n'); fs.writeFileSync(path.join(root, 'refs.bib'), '% refs\n');
    git('add', '.'); commit('Initial');
    fs.writeFileSync(path.join(root, 'main.tex'), 'One, revised.\n'); fs.writeFileSync(path.join(root, 'refs.bib'), '% refs, more\n');
    let status = await gitStage(root, ['main.tex'], true);
    assert.deepEqual(status.files.map(file => [file.path, file.staged, file.unstaged]), [['main.tex', true, false], ['refs.bib', false, true]]);
    await gitCommit(root, 'First batch', null);
    assert.equal(git('show', '--name-only', '--format=%s', 'HEAD'), 'First batch\n\nmain.tex');
    status = await gitStatus(root);
    assert.deepEqual(status.files.map(file => file.path), ['refs.bib']);
    await assert.rejects(gitCommit(root, 'Nothing staged', null), /Stage at least one change/);
    status = await gitStage(root, ['refs.bib'], true);
    status = await gitStage(root, ['refs.bib'], false);
    assert.equal(status.files[0].staged, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('discarding a file keeps its staged part and deletes only untracked files', async () => {
  const { root, git, commit } = repository();
  try {
    fs.writeFileSync(path.join(root, 'main.tex'), 'One.\n'); fs.writeFileSync(path.join(root, 'refs.bib'), '% refs\n');
    git('add', '.'); commit('Initial');
    fs.writeFileSync(path.join(root, 'main.tex'), 'One, staged.\n'); await gitStage(root, ['main.tex'], true);
    fs.writeFileSync(path.join(root, 'main.tex'), 'One, staged, then edited.\n');
    fs.writeFileSync(path.join(root, 'refs.bib'), '% refs, edited\n'); fs.writeFileSync(path.join(root, 'draft.tex'), 'Scratch.\n');
    await assert.rejects(gitDiscard(root, ['missing.tex']), /Select at least one changed file/);
    const status = await gitDiscard(root, ['main.tex', 'refs.bib', 'draft.tex']);
    assert.equal(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), 'One, staged.\n', 'The staged version stays');
    assert.equal(fs.readFileSync(path.join(root, 'refs.bib'), 'utf8'), '% refs\n');
    assert.equal(fs.existsSync(path.join(root, 'draft.tex')), false);
    assert.deepEqual(status.files.map(file => [file.path, file.staged, file.unstaged]), [['main.tex', true, false]]);
    await assert.rejects(gitDiscard(root, ['main.tex']), /Select at least one changed file/, 'Only unstaged changes can be discarded');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the PDF comparison reverts and restores single changes, and their staged part', { skip: !hasTeX && 'needs latexmk' }, async () => {
  const { root, git, commit } = repository();
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-changes-state-'));
  const changes = new Changes(state);
  const paragraphs = (edits: Record<number, string>) => `\\documentclass{article}\n\\begin{document}\n${Array.from({ length: 24 }, (_, i) => `${edits[i] ?? (i === 2 ? 'The method is fast and the result is useful.' : `Paragraph ${i} of the paper.`)}\n\n`).join('')}\\end{document}\n`;
  try {
    fs.writeFileSync(path.join(root, 'main.tex'), paragraphs({}));
    git('add', '.'); commit('Initial');
    fs.writeFileSync(path.join(root, 'main.tex'), paragraphs({ 2: 'The method is efficient and the result is practical.', 20: 'Paragraph 20 of the manuscript.' }));
    fs.writeFileSync(path.join(root, 'main.aux'), 'build output');
    let page: any;
    for (let tries = 0; tries < 240; tries++) {
      page = await changes.state('p', root, 'token');
      if (page.state !== 'building') break;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    assert.equal(page.state, 'reviewing', JSON.stringify(page.job));
    const [early, neighbor, late] = changes.detail('p', page.latest).units;
    assert.deepEqual(changes.detail('p', page.latest).units.map((unit: any) => unit.file), ['main.tex', 'main.tex', 'main.tex'], 'Untracked build output is left out');

    // The Git panel staged part of the file: the neighbour and the late change.
    const staged = paragraphs({ 2: 'The method is fast and the result is practical.', 20: 'Paragraph 20 of the manuscript.' });
    stageText(root, 'main.tex', staged);
    page = await changes.state('p', root, 'token', page.latest);
    assert.deepEqual(page.decisions, { [early.id]: 'pending', [neighbor.id]: 'accepted', [late.id]: 'accepted' }, 'The comparison reflects the actual index without hiding staged changes');

    page = await changes.act('p', root, 'token', 'revert', page.latest, [early.id]);
    assert.equal(page.decisions[early.id], 'rejected');
    assert.doesNotMatch(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), /efficient/);
    assert.match(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), /Paragraph 20 of the manuscript\./);
    assert.equal(git('show', ':main.tex'), staged.trim(), 'Reverting an unstaged change leaves the index alone');

    page = await changes.undo('p', root, 'token', page.undo.id);
    assert.deepEqual(page.restored, [early.id]);
    assert.match(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), /efficient/);
    assert.equal(git('show', ':main.tex'), staged.trim(), 'Undoing a revert keeps what is staged');

    // Reverting a staged change takes it out of the index too; undo puts it back.
    page = await changes.act('p', root, 'token', 'revert', page.latest, [late.id]);
    assert.doesNotMatch(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), /manuscript/);
    assert.doesNotMatch(git('show', ':main.tex'), /manuscript/);
    assert.match(git('show', ':main.tex'), /The method is fast and the result is practical/, 'The rest of the staged part stays');
    page = await changes.undo('p', root, 'token', page.undo.id);
    assert.equal(git('show', ':main.tex'), staged.trim());
    assert.match(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), /Paragraph 20 of the manuscript\./);

    // Turning on indirect changes compares the same trees again, with them.
    const before = page.latest;
    changes.indirectChanges = () => true;
    for (let tries = 0; tries < 240; tries++) {
      page = await changes.state('p', root, 'token');
      if (page.latest !== before && page.state !== 'building') break;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    assert.notEqual(page.latest, before, 'A new comparison follows the setting');
  } finally {
    // Revert/undo can schedule another comparison. Let its build release the
    // repository lock before deleting the fixture, or it retries a missing path.
    for (let tries = 0; changes.busyForUpdate && tries < 240; tries++) await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(changes.busyForUpdate, false, 'Background comparisons must finish before removing the paper');
    fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true });
  }
});

test('reverting and undoing in a partly staged UTF-8 BOM file preserves the BOM and unshifted text', async () => {
  const { root, git, commit } = repository();
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-changes-bom-state-'));
  const changes = new Changes(state, 'paper.md');
  const file = path.join(root, 'paper.md');
  const head = '\uFEFFHello world is fast and the result is useful.\n';
  const work = '\uFEFFGreetings world is efficient and the result is practical.\n';
  const indexBytes = () => execFileSync('git', ['show', ':paper.md'], { cwd: root });
  try {
    fs.writeFileSync(file, head);
    git('add', '.'); commit('Initial BOM');
    fs.writeFileSync(file, work);

    let page: any;
    for (let tries = 0; tries < 240; tries++) {
      page = await changes.state('p', root, 'token');
      assert.notEqual(page.state, 'build_failed', JSON.stringify(page.job));
      if (page.state !== 'building') break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(page.state, 'reviewing', JSON.stringify(page.job));
    const initialRound = page.latest;
    const units = changes.detail('p', initialRound).units;
    assert.deepEqual(units.map((u: any) => [u.old_text, u.new_text]), [
      ['Hello', 'Greetings'],
      ['fast', 'efficient'],
      ['useful', 'practical'],
    ]);
    const [first, second, third] = units;

    // The Git panel staged the first word right after the BOM.
    stageText(root, 'paper.md', '\uFEFFGreetings world is fast and the result is useful.\n');
    page = await changes.state('p', root, 'token', initialRound);
    assert.deepEqual(page.decisions, { [first.id]: 'accepted', [second.id]: 'pending', [third.id]: 'pending' });

    // Revert unstaged edit on disk: BOM and exact unshifted text survive on disk and in index.
    page = await changes.act('p', root, 'token', 'revert', initialRound, [third.id]);
    assert.deepEqual(fs.readFileSync(file), Buffer.from('\uFEFFGreetings world is efficient and the result is useful.\n'));
    assert.deepEqual(indexBytes(), Buffer.from('\uFEFFGreetings world is fast and the result is useful.\n'));
    assert.equal(page.decisions[third.id], 'rejected');

    // Revert staged first-word edit: both disk and Git index revert cleanly with BOM preserved.
    page = await changes.act('p', root, 'token', 'revert', initialRound, [first.id]);
    assert.deepEqual(fs.readFileSync(file), Buffer.from('\uFEFFHello world is efficient and the result is useful.\n'));
    assert.deepEqual(indexBytes(), Buffer.from(head));

    // Undo restores disk and staged index with BOM intact.
    page = await changes.undo('p', root, 'token', page.undo.id);
    assert.deepEqual(fs.readFileSync(file), Buffer.from('\uFEFFGreetings world is efficient and the result is useful.\n'));
    assert.deepEqual(indexBytes(), Buffer.from('\uFEFFGreetings world is fast and the result is useful.\n'));

    // Revert the restored staged edit from the updated comparison: disk and index match HEAD's first word, BOM included.
    for (let tries = 0; tries < 240; tries++) {
      page = await changes.state('p', root, 'token');
      if (page.state !== 'building' && !changes.busyForUpdate) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const restoredFirst = changes.detail('p', page.latest).units.find((u: any) => u.old_text === 'Hello');
    assert.ok(restoredFirst);
    await changes.act('p', root, 'token', 'revert', page.latest, [restoredFirst.id]);
    assert.deepEqual(fs.readFileSync(file), Buffer.from('\uFEFFHello world is efficient and the result is useful.\n'));
    assert.deepEqual(indexBytes(), Buffer.from(head));
  } finally {
    for (let tries = 0; changes.busyForUpdate && tries < 240; tries++) await new Promise(resolve => setTimeout(resolve, 50));
    fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true });
  }
});

test('staging a whole file uses the reviewed Git object and rejects stale binary edits', async () => {
  const { root, git, commit } = repository();
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-changes-whole-'));
  const changes = new Changes(state, 'paper.md');
  const added = path.join(root, 'new file.tex'), image = path.join(root, 'figure.bin');
  try {
    git('config', 'core.autocrlf', 'true');
    fs.writeFileSync(path.join(root, 'paper.md'), '# Paper\r\n');
    fs.writeFileSync(image, Buffer.from([0, 1]));
    git('add', '.'); commit('Initial');
    fs.writeFileSync(added, 'First\r\nSecond\r\n');
    fs.writeFileSync(image, Buffer.from([0, 2]));
    const status = await changes.buildForCli('p', root, true);
    assert.equal(status.state, 'ready');
    const round = status.round!;
    const units = changes.detail('p', round).units;
    const textUnit = units.find(unit => unit.file === 'new file.tex')!;
    const binaryUnit = units.find(unit => unit.file === 'figure.bin')!;
    assert.ok(textUnit.whole_file && binaryUnit.whole_file);
    let page = await changes.act('p', root, 'token', 'stage', round, [textUnit.id]);
    assert.equal(page.decisions[textUnit.id], 'accepted');
    assert.equal(execFileSync('git', ['show', ':new file.tex'], { cwd: root }).toString(), 'First\nSecond\n');
    assert.equal(fs.readFileSync(added, 'utf8'), 'First\r\nSecond\r\n');
    page = await changes.act('p', root, 'token', 'unstage', round, [textUnit.id]);
    assert.equal(page.decisions[textUnit.id], 'pending');
    assert.equal(git('diff', '--cached', '--name-only'), '');

    // An external chmod changes the index entry without changing its blob.
    git('update-index', '--cacheinfo', '100755', git('rev-parse', 'HEAD:figure.bin'), 'figure.bin');
    for (const action of ['stage', 'unstage', 'revert'] as const) {
      await assert.rejects(changes.act('p', root, 'token', action, round, [binaryUnit.id]), /staged elsewhere|changed since this comparison/);
      assert.match(git('ls-files', '-s', '--', 'figure.bin'), /^100755 /);
      assert.deepEqual(fs.readFileSync(image), Buffer.from([0, 2]));
    }
    git('reset', '-q', 'HEAD', '--', 'figure.bin');
    fs.writeFileSync(image, Buffer.from([0, 3]));
    for (const action of ['stage', 'revert'] as const) {
      await assert.rejects(changes.act('p', root, 'token', action, round, [binaryUnit.id]), /changed since this comparison/);
    }
    assert.equal(git('diff', '--cached', '--name-only'), '');
    assert.deepEqual(fs.readFileSync(image), Buffer.from([0, 3]));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test('a partly staged CRLF file under core.autocrlf is reverted and restored in its own line endings', async () => {
  // Git stores the file with LF, so the comparison's snapshot has LF while
  // the file on disk keeps CRLF.
  const { root, git, commit } = repository();
  git('config', 'core.autocrlf', 'true');
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-changes-crlf-state-'));
  const changes = new Changes(state, 'paper.md');
  const file = path.join(root, 'paper.md');
  const crlf = (text: string) => text.replace(/\n/g, '\r\n');
  const indexBytes = () => execFileSync('git', ['show', ':paper.md'], { cwd: root }).toString();
  try {
    fs.writeFileSync(file, crlf('# Title\n\nThe first paragraph is short.\n\nThe second paragraph is long.\n'));
    git('add', '.'); commit('Initial');
    fs.writeFileSync(file, crlf('# Title\n\nThe first paragraph is brief.\n\nThe second paragraph is lengthy.\n'));
    let page: any;
    for (let tries = 0; tries < 240; tries++) {
      page = await changes.state('p', root, 'token');
      if (page.state !== 'building') break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(page.state, 'reviewing', JSON.stringify(page.job));
    const units = changes.detail('p', page.latest).units;
    assert.deepEqual(units.map((u: any) => [u.old_text, u.new_text]), [['short', 'brief'], ['long', 'lengthy']], 'only the words changed');
    const [first, second] = units;

    // The Git panel staged the first change; Git stores it with LF.
    const staged = '# Title\n\nThe first paragraph is brief.\n\nThe second paragraph is long.\n';
    stageText(root, 'paper.md', staged);
    page = await changes.state('p', root, 'token', page.latest);
    assert.equal(page.decisions[first.id], 'accepted');
    const original = fs.readFileSync(file);
    page = await changes.act('p', root, 'token', 'unstage', page.latest, [first.id]);
    assert.equal(page.decisions[first.id], 'pending');
    assert.equal(indexBytes(), git('show', 'HEAD:paper.md') + '\n');
    page = await changes.act('p', root, 'token', 'stage', page.latest, [first.id]);
    assert.equal(page.decisions[first.id], 'accepted');
    assert.equal(page.decisions[second.id], 'pending');
    assert.equal(indexBytes(), staged);
    assert.deepEqual(fs.readFileSync(file), original);

    page = await changes.act('p', root, 'token', 'revert', page.latest, [second.id]);
    assert.equal(fs.readFileSync(file, 'utf8'), crlf('# Title\n\nThe first paragraph is brief.\n\nThe second paragraph is long.\n'), 'the revert keeps CRLF on disk');
    assert.equal(indexBytes(), staged, 'the staged text stays in the index with LF');
    page = await changes.undo('p', root, 'token', page.undo.id);
    assert.equal(fs.readFileSync(file, 'utf8'), crlf('# Title\n\nThe first paragraph is brief.\n\nThe second paragraph is lengthy.\n'));
    assert.equal(indexBytes(), staged);
  } finally {
    for (let tries = 0; changes.busyForUpdate && tries < 240; tries++) await new Promise(resolve => setTimeout(resolve, 50));
    fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true });
  }
});

test('without line-ending rules, reverting a file saved with CRLF restores the committed LF text', async () => {
  const { root, git, commit } = repository();
  git('config', 'core.autocrlf', 'false');
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-changes-lf-state-'));
  const changes = new Changes(state, 'paper.md');
  const file = path.join(root, 'paper.md'), head = '# Title\n\nThe first paragraph is short.\n';
  try {
    fs.writeFileSync(file, head); git('add', '.'); commit('Initial');
    fs.writeFileSync(file, head.replace('short', 'brief').replace(/\n/g, '\r\n'));
    let page: any;
    for (let tries = 0; tries < 240; tries++) {
      page = await changes.state('p', root, 'token');
      if (page.state !== 'building') break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const units = changes.detail('p', page.latest).units;
    await changes.act('p', root, 'token', 'revert', page.latest, units.map((u: any) => u.id));
    assert.equal(fs.readFileSync(file, 'utf8'), head);

    // Line endings changed after the comparison are a change Git sees, not a conversion.
    fs.writeFileSync(file, head.replace('short', 'brief'));
    let edited: any[] = [];
    for (let tries = 0; tries < 240 && !edited.length; tries++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      page = await changes.state('p', root, 'token');
      if (page.state === 'reviewing') edited = changes.detail('p', page.latest).units.filter((u: any) => u.new_text === 'brief');
    }
    assert.equal(edited.length, 1);
    const saved = head.replace('short', 'brief').replace(/\n/g, '\r\n');
    fs.writeFileSync(file, saved);
    await assert.rejects(changes.act('p', root, 'token', 'revert', page.latest, edited.map((u: any) => u.id)), /changed/);
    assert.equal(fs.readFileSync(file, 'utf8'), saved);
  } finally {
    for (let tries = 0; changes.busyForUpdate && tries < 240; tries++) await new Promise(resolve => setTimeout(resolve, 50));
    fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true });
  }
});

test('the PDF comparison stages, reverts and restores single changes', { skip: !hasTeX && 'needs latexmk' }, async () => {
  const { root, git, commit } = repository();
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-changes-state-'));
  const changes = new Changes(state);
  const paragraphs = (edits: Record<number, string>) => `\\documentclass{article}\n\\begin{document}\n${Array.from({ length: 24 }, (_, i) => `${edits[i] ?? (i === 2 ? 'The method is fast and the result is useful.' : `Paragraph ${i} of the paper.`)}\n\n`).join('')}\\end{document}\n`;
  try {
    fs.writeFileSync(path.join(root, 'main.tex'), paragraphs({}));
    git('add', '.'); commit('Initial');
    fs.writeFileSync(path.join(root, 'main.tex'), paragraphs({ 2: 'The method is efficient and the result is practical.', 20: 'Paragraph 20 of the manuscript.' }));
    fs.writeFileSync(path.join(root, 'main.aux'), 'build output');
    let page: any;
    for (let tries = 0; tries < 240; tries++) {
      page = await changes.state('p', root, 'token');
      if (page.state !== 'building') break;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    assert.equal(page.state, 'reviewing', JSON.stringify(page.job));
    const [early, neighbor, late] = changes.detail('p', page.latest).units;
    assert.deepEqual(changes.detail('p', page.latest).units.map((unit: any) => unit.file), ['main.tex', 'main.tex', 'main.tex'], 'Untracked build output is left out');

    page = await changes.act('p', root, 'token', 'stage', page.latest, [neighbor.id]);
    assert.match(git('show', ':main.tex'), /The method is fast and the result is practical/);
    assert.equal(page.decisions[early.id], 'pending', 'Staging one word leaves its same-line neighbour pending');
    page = await changes.act('p', root, 'token', 'stage', page.latest, [late.id]);
    assert.deepEqual(page.decisions, { [early.id]: 'pending', [neighbor.id]: 'accepted', [late.id]: 'accepted' });
    assert.match(git('diff', '--cached'), /\+Paragraph 20 of the manuscript\./);
    assert.doesNotMatch(git('diff', '--cached'), /efficient/);

    page = await changes.act('p', root, 'token', 'revert', page.latest, [early.id]);
    assert.equal(page.decisions[early.id], 'rejected');
    assert.doesNotMatch(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), /efficient/);
    assert.match(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), /Paragraph 20 of the manuscript\./);

    page = await changes.undo('p', root, 'token', page.undo.id);
    assert.deepEqual(page.restored, [early.id]);
    assert.match(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), /efficient/);
    assert.equal(page.decisions[late.id], 'accepted', 'Undoing a revert keeps what is staged');

    page = await changes.act('p', root, 'token', 'unstage', page.latest, [neighbor.id]);
    assert.doesNotMatch(git('show', ':main.tex'), /practical/);
    assert.equal(page.decisions[late.id], 'accepted');
    page = await changes.act('p', root, 'token', 'unstage', page.latest, [late.id]);
    assert.equal(git('diff', '--cached'), '');

    // Turning on indirect changes compares the same trees again, with them.
    const before = page.latest;
    changes.indirectChanges = () => true;
    for (let tries = 0; tries < 240; tries++) {
      page = await changes.state('p', root, 'token');
      if (page.latest !== before && page.state !== 'building') break;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    assert.notEqual(page.latest, before, 'A new comparison follows the setting');
  } finally {
    // Revert/undo can schedule another comparison. Let its build release the
    // repository lock before deleting the fixture, or it retries a missing path.
    for (let tries = 0; changes.busyForUpdate && tries < 240; tries++) await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(changes.busyForUpdate, false, 'Background comparisons must finish before removing the paper');
    fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true });
  }
});

test('staging, unstaging, reverting and undoing a UTF-8 BOM file preserves the BOM and unshifted text', async () => {
  const { root, git, commit } = repository();
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-changes-bom-state-'));
  const changes = new Changes(state, 'paper.md');
  const file = path.join(root, 'paper.md');
  const head = '\uFEFFHello world is fast and the result is useful.\n';
  const work = '\uFEFFGreetings world is efficient and the result is practical.\n';
  const indexBytes = () => execFileSync('git', ['show', ':paper.md'], { cwd: root });
  try {
    fs.writeFileSync(file, head);
    git('add', '.'); commit('Initial BOM');
    fs.writeFileSync(file, work);

    let page: any;
    for (let tries = 0; tries < 240; tries++) {
      page = await changes.state('p', root, 'token');
      assert.notEqual(page.state, 'build_failed', JSON.stringify(page.job));
      if (page.state !== 'building') break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(page.state, 'reviewing', JSON.stringify(page.job));
    const initialRound = page.latest;
    const units = changes.detail('p', initialRound).units;
    assert.deepEqual(units.map((u: any) => [u.old_text, u.new_text]), [
      ['Hello', 'Greetings'],
      ['fast', 'efficient'],
      ['useful', 'practical'],
    ]);
    const [first, second, third] = units;

    // Stage mid-line edit, then first word right after BOM: Git index keeps BOM and exact text.
    page = await changes.act('p', root, 'token', 'stage', initialRound, [second.id]);
    assert.deepEqual(indexBytes(), Buffer.from('\uFEFFHello world is efficient and the result is useful.\n'));
    assert.deepEqual(page.decisions, { [first.id]: 'pending', [second.id]: 'accepted', [third.id]: 'pending' });

    page = await changes.act('p', root, 'token', 'stage', initialRound, [first.id]);
    assert.deepEqual(indexBytes(), Buffer.from('\uFEFFGreetings world is efficient and the result is useful.\n'));
    assert.deepEqual(page.decisions, { [first.id]: 'accepted', [second.id]: 'accepted', [third.id]: 'pending' });

    // Unstage mid-line edit: BOM stays intact in Git index.
    page = await changes.act('p', root, 'token', 'unstage', initialRound, [second.id]);
    assert.deepEqual(indexBytes(), Buffer.from('\uFEFFGreetings world is fast and the result is useful.\n'));
    assert.deepEqual(page.decisions, { [first.id]: 'accepted', [second.id]: 'pending', [third.id]: 'pending' });

    // Revert unstaged edit on disk: BOM and exact unshifted text survive on disk and in index.
    page = await changes.act('p', root, 'token', 'revert', initialRound, [third.id]);
    assert.deepEqual(fs.readFileSync(file), Buffer.from('\uFEFFGreetings world is efficient and the result is useful.\n'));
    assert.deepEqual(indexBytes(), Buffer.from('\uFEFFGreetings world is fast and the result is useful.\n'));
    assert.equal(page.decisions[third.id], 'rejected');

    // Revert staged first-word edit: both disk and Git index revert cleanly with BOM preserved.
    page = await changes.act('p', root, 'token', 'revert', initialRound, [first.id]);
    assert.deepEqual(fs.readFileSync(file), Buffer.from('\uFEFFHello world is efficient and the result is useful.\n'));
    assert.deepEqual(indexBytes(), Buffer.from(head));

    // Undo restores disk and staged index with BOM intact.
    page = await changes.undo('p', root, 'token', page.undo.id);
    assert.deepEqual(fs.readFileSync(file), Buffer.from('\uFEFFGreetings world is efficient and the result is useful.\n'));
    assert.deepEqual(indexBytes(), Buffer.from('\uFEFFGreetings world is fast and the result is useful.\n'));

    // Unstage remaining staged edit from the updated comparison: index matches HEAD byte-for-byte including BOM.
    for (let tries = 0; tries < 240; tries++) {
      page = await changes.state('p', root, 'token');
      if (page.state !== 'building' && !changes.busyForUpdate) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const restoredFirst = changes.detail('p', page.latest).units.find((u: any) => u.old_text === 'Hello');
    assert.ok(restoredFirst);
    await changes.act('p', root, 'token', 'unstage', page.latest, [restoredFirst.id]);
    assert.deepEqual(indexBytes(), Buffer.from(head));
  } finally {
    for (let tries = 0; changes.busyForUpdate && tries < 240; tries++) await new Promise(resolve => setTimeout(resolve, 50));
    fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true });
  }
});

test('reverting multiple files validates all targets before mutating disk and rolls back on mid-apply errors', async t => {
  const { root, git, commit } = repository();
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-changes-atomic-state-'));
  const changes = new Changes(state, 'a.md');
  const waitReady = async (after = 0) => {
    let page: any;
    for (let tries = 0; tries < 240; tries++) {
      page = await changes.state('p', root, 'token');
      assert.notEqual(page.state, 'build_failed', JSON.stringify(page.job));
      if (page.latest! > after && page.state !== 'building') return page;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Comparison did not finish');
  };
  try {
    fs.writeFileSync(path.join(root, 'a.md'), 'Original A\n');
    fs.writeFileSync(path.join(root, 'b.md'), 'Original B\n');
    git('add', '.'); commit('Initial');

    // Case 1: second file is non-regular (symlink on POSIX, directory on Windows) -> validation fails before a.md or index is touched.
    fs.writeFileSync(path.join(root, 'a.md'), 'Edited A\n');
    git('add', 'a.md');
    fs.unlinkSync(path.join(root, 'b.md'));
    if (process.platform === 'win32') {
      fs.mkdirSync(path.join(root, 'b.md'));
      fs.writeFileSync(path.join(root, 'b.md', 'nested.txt'), 'x\n');
    } else {
      fs.symlinkSync('a.md', path.join(root, 'b.md'));
    }
    let page = await waitReady();
    let units = changes.detail('p', page.latest).units;
    const unitA = units.find((u: any) => u.file === 'a.md'), unitB = units.find((u: any) => u.file === 'b.md');
    assert.ok(unitA && unitB);
    const pair = [unitA.id, unitB.id];
    await assert.rejects(
      changes.act('p', root, 'token', 'revert', page.latest, pair),
      /not a regular file/,
    );
    assert.equal(fs.readFileSync(path.join(root, 'a.md'), 'utf8'), 'Edited A\n', 'first file on disk must stay untouched');
    assert.equal(git('show', ':a.md'), 'Edited A', 'first file in index must stay untouched');
    assert.equal((await changes.state('p', root, 'token')).undo, null);

    // Case 2: mid-apply write failure on second file rolls back first file's disk content and staged index entry.
    fs.rmSync(path.join(root, 'b.md'), { recursive: true, force: true });
    fs.writeFileSync(path.join(root, 'b.md'), 'Edited B\n');
    git('add', 'b.md');
    page = await waitReady(page.latest);
    units = changes.detail('p', page.latest).units;
    assert.deepEqual(units.map((u: any) => u.file), ['a.md', 'b.md']);
    const originalWrite = fs.writeFileSync;
    t.mock.method(fs, 'writeFileSync', (target: any, ...rest: any[]) => {
      if (path.resolve(String(target)) === path.resolve(root, 'b.md')) throw new Error('simulated disk failure');
      return (originalWrite as any)(target, ...rest);
    });
    await assert.rejects(
      changes.act('p', root, 'token', 'revert', page.latest, units.map((u: any) => u.id)),
      /simulated disk failure/,
    );
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(path.join(root, 'a.md'), 'utf8'), 'Edited A\n', 'first file must roll back after second-file write error');
    assert.equal(git('show', ':a.md'), 'Edited A', 'first file index entry must roll back');
    assert.equal(fs.readFileSync(path.join(root, 'b.md'), 'utf8'), 'Edited B\n');
    assert.equal(git('show', ':b.md'), 'Edited B');
    assert.equal((await changes.state('p', root, 'token')).undo, null);

    // Case 3: undo refuses to write through a symlink or directory replacing the reverted file,
    // even when the symlink target holds the exact post-revert bytes.
    page = await changes.act('p', root, 'token', 'revert', page.latest, [units[0].id]);
    const undoId = page.undo.id;
    const expectedAfterRevert = fs.readFileSync(path.join(root, 'a.md'));
    fs.writeFileSync(path.join(root, 'target.md'), expectedAfterRevert);
    fs.rmSync(path.join(root, 'a.md'), { force: true });
    if (process.platform === 'win32') fs.mkdirSync(path.join(root, 'a.md'));
    else fs.symlinkSync('target.md', path.join(root, 'a.md'));
    await assert.rejects(changes.undo('p', root, 'token', undoId), /changed after the revert/);
    assert.deepEqual(fs.readFileSync(path.join(root, 'target.md')), expectedAfterRevert, 'symlink target must not be overwritten by undo');
  } finally {
    t.mock.restoreAll();
    for (let tries = 0; changes.busyForUpdate && tries < 240; tries++) await new Promise(resolve => setTimeout(resolve, 50));
    fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true });
  }
});

test('reverting multiple files detects concurrent edits mid-apply, keeps staged-addition guards, and preserves executable permissions on rollback and undo', async t => {
  const { root, git, commit } = repository();
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-changes-regressions-state-'));
  const changes = new Changes(state, 'a.md');
  const waitReady = async (after = 0) => {
    let page: any;
    for (let tries = 0; tries < 240; tries++) {
      page = await changes.state('p', root, 'token');
      assert.notEqual(page.state, 'build_failed', JSON.stringify(page.job));
      if (page.latest! > after && page.state !== 'building') return page;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Comparison did not finish');
  };
  try {
    fs.writeFileSync(path.join(root, 'a.md'), 'Original A\n');
    fs.writeFileSync(path.join(root, 'b.md'), 'Original B\n');
    git('add', '.'); commit('Initial');

    // 1. Concurrent edit to b.md while reverting a.md is detected before mutating b.md; a.md rolls back and b.md keeps the concurrent edit.
    fs.writeFileSync(path.join(root, 'a.md'), 'Edited A\n');
    fs.writeFileSync(path.join(root, 'b.md'), 'Edited B\n');
    git('add', 'a.md', 'b.md');
    let page = await waitReady();
    let units = changes.detail('p', page.latest).units;
    const unitA = units.find((u: any) => u.file === 'a.md'), unitB = units.find((u: any) => u.file === 'b.md');
    assert.ok(unitA && unitB);
    const originalWrite = fs.writeFileSync;
    let injected = false;
    t.mock.method(fs, 'writeFileSync', (target: any, ...rest: any[]) => {
      const result = (originalWrite as any)(target, ...rest);
      if (!injected && path.resolve(String(target)) === path.resolve(root, 'a.md')) {
        injected = true;
        originalWrite(path.join(root, 'b.md'), 'Concurrent edit B\n');
      }
      return result;
    });
    await assert.rejects(
      changes.act('p', root, 'token', 'revert', page.latest, [unitA.id, unitB.id]),
      /b\.md changed on disk/,
    );
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(path.join(root, 'a.md'), 'utf8'), 'Edited A\n', 'first file must roll back after concurrent edit on second file');
    assert.equal(git('show', ':a.md'), 'Edited A', 'first file index entry must roll back');
    assert.equal(fs.readFileSync(path.join(root, 'b.md'), 'utf8'), 'Concurrent edit B\n', 'concurrent edit to second file must not be overwritten');
    assert.equal((await changes.state('p', root, 'token')).undo, null);
    for (let tries = 0; changes.busyForUpdate && tries < 240; tries++) await new Promise(resolve => setTimeout(resolve, 50));
    page = await changes.state('p', root, 'token');

    // 2. Reverting a staged addition that was edited again on disk respects Git's staged-content protection and rolls back earlier files.
    fs.writeFileSync(path.join(root, 'b.md'), 'Original B\n');
    git('reset', '-q', 'HEAD', '--', 'b.md');
    fs.writeFileSync(path.join(root, 'added.md'), 'Staged V1\n');
    git('add', 'added.md');
    fs.writeFileSync(path.join(root, 'added.md'), 'Working V2\n');
    page = await waitReady(page.latest);
    units = changes.detail('p', page.latest).units;
    const revA = units.find((u: any) => u.file === 'a.md'), revAdded = units.find((u: any) => u.file === 'added.md');
    assert.ok(revA && revAdded);
    await assert.rejects(
      changes.act('p', root, 'token', 'revert', page.latest, [revA.id, revAdded.id]),
      /staged content different|rm --cached/i,
    );
    assert.equal(fs.readFileSync(path.join(root, 'a.md'), 'utf8'), 'Edited A\n', 'first file must roll back when git rm --cached rejects second file');
    assert.equal(git('show', ':a.md'), 'Edited A');
    assert.equal(fs.readFileSync(path.join(root, 'added.md'), 'utf8'), 'Working V2\n', 'working file must stay on disk when git rm --cached rejects');
    assert.equal(git('show', ':added.md'), 'Staged V1', 'staged addition must remain protected in index');
    assert.equal((await changes.state('p', root, 'token')).undo, null);
    for (let tries = 0; changes.busyForUpdate && tries < 240; tries++) await new Promise(resolve => setTimeout(resolve, 50));
    page = await changes.state('p', root, 'token');

    // 3. Rollback and undo restore executable permissions on POSIX.
    if (process.platform !== 'win32') {
      git('rm', '-f', '-q', '--cached', 'added.md');
      fs.rmSync(path.join(root, 'added.md'), { force: true });
      const script = path.join(root, 'run.sh');
      fs.writeFileSync(script, '#!/bin/sh\necho hi\n', { mode: 0o755 });
      fs.chmodSync(script, 0o755);
      fs.writeFileSync(path.join(root, 'b.md'), 'Edited B\n');
      page = await waitReady(page.latest);
      units = changes.detail('p', page.latest).units;
      const runUnit = units.find((u: any) => u.file === 'run.sh'), bUnit = units.find((u: any) => u.file === 'b.md');
      assert.ok(runUnit && bUnit);
      t.mock.method(fs, 'writeFileSync', (target: any, ...rest: any[]) => {
        if (path.resolve(String(target)) === path.resolve(root, 'b.md')) throw new Error('simulated disk failure');
        return (originalWrite as any)(target, ...rest);
      });
      await assert.rejects(
        changes.act('p', root, 'token', 'revert', page.latest, [runUnit.id, bUnit.id]),
        /simulated disk failure/,
      );
      t.mock.restoreAll();
      assert.equal(fs.readFileSync(script, 'utf8'), '#!/bin/sh\necho hi\n');
      assert.equal(fs.statSync(script).mode & 0o777, 0o755, 'rollback must preserve executable permissions');

      // Undo also restores executable permissions after reverting the added script.
      page = await changes.act('p', root, 'token', 'revert', page.latest, [runUnit.id]);
      assert.equal(fs.existsSync(script), false);
      await changes.undo('p', root, 'token', page.undo.id);
      assert.equal(fs.readFileSync(script, 'utf8'), '#!/bin/sh\necho hi\n');
      assert.equal(fs.statSync(script).mode & 0o777, 0o755, 'undo must preserve executable permissions');
    }
  } finally {
    t.mock.restoreAll();
    for (let tries = 0; changes.busyForUpdate && tries < 240; tries++) await new Promise(resolve => setTimeout(resolve, 50));
    fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(state, { recursive: true, force: true });
  }
});
