import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Builder, BuildError } from '../engine/src/core/build.ts';
import { gitHistory, gitVersion, gitVersionDiff, gitRestoreVersion } from '../src/server/git-history.ts';
import { gitOverview } from '../src/server/git-overview.ts';
import { buildHistoryPair } from '../src/server/history-build.ts';
import { gitStatus, Manuscripts, mergeConflicts, recentCommitSubjects } from '../src/server/manuscript.ts';

function fixture(t: test.TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-versions-')));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  git('init', '-q', '-b', 'main');
  for (const [key, value] of [['user.name', 'Writer'], ['user.email', 'writer@localhost'], ['commit.gpgsign', 'false'], ['core.hooksPath', path.join(root, '.git/no-hooks')]]) git('config', key, value);
  const write = (name: string, text: string | Buffer) => fs.writeFileSync(path.join(root, name), text);
  const commit = (message: string) => { git('add', '-A'); git('commit', '--allow-empty', '-qm', message); return git('rev-parse', 'HEAD'); };
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, git, write, commit };
}

test('Git history and commit summaries stay readable with signature display enabled', async t => {
  const { root, git, write, commit } = fixture(t);
  git('config', 'core.autocrlf', 'false');
  git('config', 'diff.noprefix', 'false');
  const key = path.join(root, '.git', 'fixture-signing-key');
  try { execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key], { stdio: 'pipe' }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    t.skip('OpenSSH is needed to sign the fixture commits');
    return;
  }
  write('.git/allowed-signers', `writer@localhost ${fs.readFileSync(key + '.pub', 'utf8')}`);
  git('config', 'gpg.format', 'ssh');
  git('config', 'gpg.ssh.program', 'ssh-keygen');
  git('config', 'gpg.ssh.allowedSignersFile', path.join(root, '.git', 'allowed-signers'));
  git('config', 'user.signingkey', key);
  git('config', 'commit.gpgsign', 'true');
  write('main.tex', 'Initial text\n');
  const initial = commit('First draft');
  git('checkout', '-qb', 'revision');
  write('main.tex', 'Different text\n');
  commit('Propose revision');
  git('checkout', '-q', 'main');
  write('main.tex', 'Revised text\n');
  const head = commit('Review draft');
  git('config', 'log.showSignature', 'true');
  assert.match(git('log', '-1', '--format=%s'), /Good "git" signature/);

  await t.test('version rows include usable commit hashes', async () => {
    const { versions } = await gitHistory(root);
    assert.deepEqual(versions.map(({ hash, message }) => [hash, message]), [[head, 'Review draft'], [initial, 'First draft']]);
    assert.deepEqual((await gitVersion(root, head)).version, versions[0]);
  });
  await t.test('version diffs start with the patch', async () => {
    const { diff } = await gitVersionDiff(root, head, 'main.tex');
    assert.match(diff, /^diff --git a\/main\.tex b\/main\.tex\n/);
    assert.match(diff, /\+Revised text/);
  });
  await t.test('the commit graph contains only commits', async () => {
    const { commits } = await gitOverview(root);
    assert.deepEqual(commits.map(({ subject }) => subject).sort(), ['First draft', 'Propose revision', 'Review draft']);
  });
  await t.test('the status hash and recent subjects contain just commit data', async () => {
    assert.equal((await gitStatus(root)).head?.hash, git('rev-parse', '--short', 'HEAD'));
    assert.deepEqual(await recentCommitSubjects(root), ['Review draft', 'First draft']);
  });
  await t.test('merge conflict context contains just the subjects from each side', async () => {
    assert.throws(
      () => git('merge', '--no-ff', 'revision'),
      (error: unknown) => (error as { status?: number }).status === 1 && fs.existsSync(path.join(root, '.git', 'MERGE_HEAD')),
    );
    try {
      const context = await mergeConflicts(root);
      assert.deepEqual([context.ours, context.theirs], [['Review draft'], ['Propose revision']]);
    } finally {
      if (fs.existsSync(path.join(root, '.git', 'MERGE_HEAD'))) git('merge', '--abort');
    }
  });
  await t.test('the restore commit uses the original subject', async () => {
    const restored = await gitRestoreVersion(root, initial, head);
    assert.equal(git('log', '-1', '--no-show-signature', '--format=%s', restored.commit), 'Restore version: First draft');
  });
});

test('version history paginates without losing messages and follows the manuscript through merges', async t => {
  const { root, git, write, commit } = fixture(t);
  assert.deepEqual(await gitHistory(root), { versions: [], next: null });
  write('main.tex', 'Initial\n'); const first = commit('First draft\n\nA full explanation.\nSecond paragraph.');
  for (let i = 0; i < 30; i++) commit(`Revision ${i}`);
  const one = await gitHistory(root), two = await gitHistory(root, one.next!);
  assert.equal(one.versions.length, 30); assert.equal(two.versions.length, 1); assert.equal(two.next, null);
  assert.equal(two.versions[0].message, 'First draft\n\nA full explanation.\nSecond paragraph.');
  assert.equal(two.versions[0].author, 'Writer'); assert.ok(two.versions[0].date > 0);
  git('config', 'color.ui', 'always');
  const firstDiff = (await gitVersionDiff(root, first, 'main.tex')).diff;
  assert.match(firstDiff, /\+Initial/);
  assert.ok(!firstDiff.includes('\x1b['), 'Host Git colors must not corrupt the source diff');
  git('config', 'color.ui', 'auto');
  git('checkout', '-qb', 'task'); write('results.tex', 'Result\n'); const task = commit('Task intermediate step');
  git('checkout', '-q', 'main'); commit('Other manuscript change'); git('merge', '--no-ff', '-qm', 'Apply results', 'task');
  const merge = git('rev-parse', 'HEAD'), history = await gitHistory(root);
  assert.equal(history.versions[0].hash, merge); assert.ok(!history.versions.some(version => version.hash === task));
  assert.deepEqual((await gitVersion(root, merge)).files, [{ path: 'results.tex', status: 'A' }]);
  assert.match((await gitVersionDiff(root, merge, 'results.tex')).diff, /\+Result/);
  await assert.rejects(gitVersion(root, '--all'), /Choose a version/);
  await assert.rejects(gitVersionDiff(root, merge, '../main.tex'), /did not change/);
});

test('restoring a snapshot creates a new version and preserves later history, renames, binary files and symlinks', { skip: process.platform === 'win32' && 'file links need Windows Developer Mode' }, async t => {
  const { root, git, write, commit } = fixture(t);
  write('main.tex', 'Original\n'); write('image.bin', Buffer.from([0, 1, 2, 255]));
  fs.symlinkSync('main.tex', path.join(root, 'link.tex'));
  const original = commit('Before results');
  git('mv', 'main.tex', 'results\tfinal.tex'); write('results\tfinal.tex', 'Original\nMore results\n'); write('new.tex', 'New');
  fs.unlinkSync(path.join(root, 'image.bin')); const latest = commit('Add results');
  assert.ok((await gitVersion(root, latest)).files.some(file => file.path === 'results\tfinal.tex'));
  const restored = await gitRestoreVersion(root, original, latest);
  assert.equal(git('rev-parse', 'HEAD^'), latest);
  assert.equal(git('rev-parse', 'HEAD^{tree}'), git('rev-parse', `${original}^{tree}`));
  assert.equal(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), 'Original\n');
  assert.equal(fs.existsSync(path.join(root, 'new.tex')), false);
  assert.equal(fs.readlinkSync(path.join(root, 'link.tex')), 'main.tex');
  assert.deepEqual(fs.readFileSync(path.join(root, 'image.bin')), Buffer.from([0, 1, 2, 255]));
  assert.deepEqual(restored.git.files, []);
  assert.match((await gitHistory(root)).versions[0].message, /^Restore version: Before results/);
  await gitRestoreVersion(root, latest, restored.commit);
  assert.equal(git('rev-parse', 'HEAD^{tree}'), git('rev-parse', `${latest}^{tree}`), 'A restoration can itself be undone through history');
});

test('restoring refuses stale versions, dirty index/worktree, untracked files and in-progress operations without touching them', async t => {
  const { root, git, write, commit } = fixture(t);
  write('main.tex', 'First'); const first = commit('First'); write('main.tex', 'Second'); const head = commit('Second');
  await assert.rejects(gitRestoreVersion(root, first, first), /current version changed/);
  for (const mode of ['unstaged', 'staged', 'untracked']) {
    write(mode === 'untracked' ? 'notes.tex' : 'main.tex', mode);
    if (mode === 'staged') git('add', 'main.tex');
    const before = git('status', '--porcelain=v2');
    await assert.rejects(gitRestoreVersion(root, first, head), /Save current changes/);
    assert.equal(git('status', '--porcelain=v2'), before); assert.equal(git('rev-parse', 'HEAD'), head);
    if (mode === 'untracked') fs.unlinkSync(path.join(root, 'notes.tex')); else git('restore', '--staged', '--worktree', 'main.tex');
  }
  fs.mkdirSync(path.join(root, '.git/rebase-merge'));
  await assert.rejects(gitRestoreVersion(root, first, head), /Finish the current Git operation/);
  fs.rmdirSync(path.join(root, '.git/rebase-merge'));
  git('checkout', '--detach', '-q'); await assert.rejects(gitRestoreVersion(root, first, head), /Check out a branch/);
  git('checkout', '-q', 'main'); await assert.rejects(gitRestoreVersion(root, head, head), /already matches/);
});

test('ignored files that collide with an old version are protected', async t => {
  const { root, git, write, commit } = fixture(t);
  write('main.tex', 'First'); write('output.pdf', 'Original PDF'); const first = commit('Tracked output');
  git('rm', '-q', 'output.pdf'); write('.gitignore', '*.pdf\n'); write('main.tex', 'Second'); const head = commit('Ignore output');
  write('output.pdf', 'New local PDF');
  await assert.rejects(gitRestoreVersion(root, first, head), /ignored files/);
  assert.equal(git('rev-parse', 'HEAD'), head); assert.equal(git('status', '--porcelain'), '');
  assert.equal(fs.readFileSync(path.join(root, 'output.pdf'), 'utf8'), 'New local PDF');
  assert.equal(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), 'Second');
});

test('restore checks ignored directory entries, including filesystem aliases and ancestors', async t => {
  const cases = [
    { name: 'case-only file alias', target: 'output.pdf', local: 'OUTPUT.PDF', probe: 'output.pdf', localProbe: 'OUTPUT.PDF' },
    { name: 'Unicode normalization alias', target: 'résumé.pdf', local: 're\u0301sume\u0301.pdf', probe: 'résumé.pdf', localProbe: 're\u0301sume\u0301.pdf' },
    { name: 'ignored file blocks a target directory alias', target: 'cache/report.tex', local: 'CACHE', probe: 'cache', localProbe: 'CACHE' },
    { name: 'ignored directory blocks a target file alias', target: 'cache', local: 'CACHE/output.pdf', probe: 'cache', localProbe: 'CACHE' },
    { name: 'unrelated ignored file in a shared directory', target: 'cache/report.tex', local: 'cache/preview.pdf', probe: 'cache/report.tex', localProbe: 'cache/preview.pdf' },
  ];
  for (const item of cases) await t.test(item.name, async t => {
    const { root, git, write, commit } = fixture(t);
    write('.gitignore', '*\n'); write('main.tex', 'First');
    fs.mkdirSync(path.dirname(path.join(root, item.target)), { recursive: true });
    write(item.target, 'Old version');
    git('add', '-f', '--', '.gitignore', 'main.tex', item.target);
    const first = commit('Old version');
    git('rm', '--', item.target); write('main.tex', 'Second'); const head = commit('Current version');
    fs.mkdirSync(path.dirname(path.join(root, item.local)), { recursive: true });
    write(item.local, 'Unsaved local content');
    // The safety check must reflect the real filesystem, even if Git's
    // case/Unicode preferences disagree. Both spellings are distinct on Linux.
    git('config', 'core.ignorecase', 'false'); git('config', 'core.precomposeUnicode', 'false');
    const aliases = fs.existsSync(path.join(root, item.probe))
      && fs.lstatSync(path.join(root, item.probe)).ino === fs.lstatSync(path.join(root, item.localProbe)).ino;
    assert.equal(git('status', '--porcelain'), '');
    const index = path.resolve(root, git('rev-parse', '--git-path', 'index')), before = fs.readFileSync(index);
    if (aliases) {
      await assert.rejects(gitRestoreVersion(root, first, head), /ignored files/);
      assert.equal(git('rev-parse', 'HEAD'), head);
      assert.deepEqual(fs.readFileSync(index), before, 'Refusing restore must preserve the index');
      assert.equal(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), 'Second');
    } else {
      const restored = await gitRestoreVersion(root, first, head);
      assert.deepEqual(restored.git.files, []);
      assert.equal(fs.readFileSync(path.join(root, item.target), 'utf8'), 'Old version');
    }
    assert.equal(fs.readFileSync(path.join(root, item.local), 'utf8'), 'Unsaved local content');
  });
});

test('restoring a linked worktree changes only its branch and checkout', async t => {
  const { root, git, write, commit } = fixture(t);
  write('main.tex', 'First'); const first = commit('First'); write('main.tex', 'Second'); const head = commit('Second');
  const linked = path.join(root, '.git/linked-preview'); git('worktree', 'add', '-qb', 'preview', linked);
  await gitRestoreVersion(linked, first, head);
  assert.equal(git('rev-parse', 'HEAD'), head); assert.equal(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), 'Second');
  assert.equal(fs.readFileSync(path.join(linked, 'main.tex'), 'utf8'), 'First');
});

test('restore preserves ignored hardlink backups while replacing the tracked entry', async t => {
  const { root, git, write, commit } = fixture(t);
  write('.gitignore', 'backup.tex\n'); write('main.tex', 'Old version\n');
  const first = commit('Old version'); write('main.tex', 'New version\n'); const head = commit('Current version');
  fs.linkSync(path.join(root, 'main.tex'), path.join(root, 'backup.tex'));
  const backup = fs.lstatSync(path.join(root, 'backup.tex'), { bigint: true });
  assert.equal(git('status', '--porcelain'), '');
  const restored = await gitRestoreVersion(root, first, head);
  assert.equal(git('rev-parse', 'HEAD^'), head);
  assert.deepEqual(restored.git.files, []);
  assert.equal(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), 'Old version\n');
  assert.equal(fs.readFileSync(path.join(root, 'backup.tex'), 'utf8'), 'New version\n');
  assert.equal(fs.lstatSync(path.join(root, 'backup.tex'), { bigint: true }).ino, backup.ino);
});

test('restore replaces a tracked symlink ancestor without traversing into ignored files', { skip: process.platform === 'win32' && 'file links need Windows Developer Mode' }, async t => {
  const { root, git, write, commit } = fixture(t);
  write('.gitignore', 'cache/\n'); fs.mkdirSync(path.join(root, 'view')); write('view/paper.tex', 'Old version\n');
  const first = commit('Old version');
  git('rm', '-r', 'view'); fs.mkdirSync(path.join(root, 'cache')); write('cache/paper.tex', 'Private ignored content\n');
  fs.symlinkSync('cache', path.join(root, 'view'));
  const head = commit('Current version'), ignored = fs.lstatSync(path.join(root, 'cache/paper.tex'), { bigint: true });
  assert.equal(git('status', '--porcelain'), '');
  const restored = await gitRestoreVersion(root, first, head);
  assert.equal(git('rev-parse', 'HEAD^'), head);
  assert.deepEqual(restored.git.files, []);
  assert.ok(fs.lstatSync(path.join(root, 'view')).isDirectory());
  assert.equal(fs.readFileSync(path.join(root, 'view/paper.tex'), 'utf8'), 'Old version\n');
  assert.equal(fs.readFileSync(path.join(root, 'cache/paper.tex'), 'utf8'), 'Private ignored content\n');
  assert.equal(fs.lstatSync(path.join(root, 'cache/paper.tex'), { bigint: true }).ino, ignored.ino);
});

test('restore still protects ignored symlinks themselves, including dangling aliases', { skip: process.platform === 'win32' && 'file links need Windows Developer Mode' }, async t => {
  const cases = [
    { target: 'output.pdf', local: 'output.pdf', probe: 'output.pdf' },
    { target: 'output.pdf', local: 'OUTPUT.PDF', probe: 'output.pdf' },
    { target: 'résumé.pdf', local: 're\u0301sume\u0301.pdf', probe: 'résumé.pdf' },
    { target: 'cache/report.tex', local: 'CACHE', probe: 'cache' },
  ];
  for (const item of cases) await t.test(`${item.target} / ${item.local}`, async t => {
    const { root, git, write, commit } = fixture(t);
    write('.gitignore', '*\n'); write('main.tex', 'First');
    fs.mkdirSync(path.dirname(path.join(root, item.target)), { recursive: true }); write(item.target, 'Old version');
    git('add', '-f', '--', '.gitignore', 'main.tex', item.target); const first = commit('Old version');
    git('rm', '--', item.target); write('main.tex', 'Second'); const head = commit('Current version');
    fs.symlinkSync('missing-local-backup', path.join(root, item.local));
    git('config', 'core.ignorecase', 'false'); git('config', 'core.precomposeUnicode', 'false');
    assert.equal(git('status', '--porcelain'), '');
    const local = fs.lstatSync(path.join(root, item.local), { bigint: true });
    const probe = fs.lstatSync(path.join(root, item.probe), { bigint: true, throwIfNoEntry: false });
    const index = path.resolve(root, git('rev-parse', '--git-path', 'index')), before = fs.readFileSync(index);
    if (probe?.ino === local.ino) {
      await assert.rejects(gitRestoreVersion(root, first, head), /ignored files/);
      assert.equal(git('rev-parse', 'HEAD'), head);
      assert.deepEqual(fs.readFileSync(index), before);
      assert.equal(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), 'Second');
    } else {
      const restored = await gitRestoreVersion(root, first, head);
      assert.deepEqual(restored.git.files, []);
      assert.equal(fs.readFileSync(path.join(root, item.target), 'utf8'), 'Old version');
    }
    assert.equal(fs.readlinkSync(path.join(root, item.local)), 'missing-local-backup');
    assert.equal(fs.lstatSync(path.join(root, item.local), { bigint: true }).ino, local.ino);
  });
});

for (const fails of ['preparation', 'real checkout']) test(`restore preserves files, index and HEAD when a filter fails during ${fails}`, async t => {
  const { root, git, write, commit } = fixture(t);
  write('.gitignore', 'backup.tex\n'); write('.gitattributes', 'z.tex filter=restore-test\n');
  write('a.tex', 'Old a\n'); write('z.tex', 'Old z\n'); const first = commit('Old version');
  write('a.tex', 'Current a\n'); write('z.tex', 'Current z\n'); const head = commit('Current version');
  fs.linkSync(path.join(root, 'z.tex'), path.join(root, 'backup.tex'));
  const backupInode = fs.lstatSync(path.join(root, 'backup.tex')).ino;
  git('config', 'filter.restore-test.clean', 'cat'); git('config', 'filter.restore-test.required', 'true');
  if (fails === 'preparation') git('config', 'filter.restore-test.smudge', 'false');
  else {
    const script = path.join(root, '.git/smudge.cjs'), counter = path.join(root, '.git/smudge-count');
    fs.writeFileSync(script, `const fs = require('node:fs'); const counter = ${JSON.stringify(counter)};\nif (fs.existsSync(counter)) process.exit(1);\nfs.writeFileSync(counter, '1'); process.stdin.pipe(process.stdout);\n`);
    const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
    git('config', 'filter.restore-test.smudge', `${quote(process.execPath)} ${quote(script)}`);
  }
  assert.equal(git('status', '--porcelain'), '');
  const before = fs.readFileSync(path.join(root, '.git/index'));
  await assert.rejects(gitRestoreVersion(root, first, head), /filter/);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.deepEqual(fs.readFileSync(path.join(root, '.git/index')), before);
  assert.equal(fs.readFileSync(path.join(root, 'a.tex'), 'utf8'), 'Current a\n');
  assert.equal(fs.readFileSync(path.join(root, 'z.tex'), 'utf8'), 'Current z\n');
  assert.equal(fs.readFileSync(path.join(root, 'backup.tex'), 'utf8'), 'Current z\n');
  assert.equal(fs.lstatSync(path.join(root, 'backup.tex')).ino, backupInode);
  assert.equal(git('status', '--porcelain'), '');
  assert.ok(!fs.readdirSync(path.join(root, '.git')).some(name => name.startsWith('papilot-restore-')));
  assert.ok(!fs.existsSync(path.join(root, '.git/index.lock')));
});

for (const concurrentEdit of [false, true]) test(`restore handles a rejected ref update${concurrentEdit ? ' without overwriting a concurrent edit' : ' by restoring file types and contents'}`, { skip: process.platform === 'win32' && 'file links need Windows Developer Mode' }, async t => {
  const { root, git, write, commit } = fixture(t);
  write('.gitignore', 'cache/\n'); write('main.tex', 'Old paper\n');
  fs.mkdirSync(path.join(root, 'view')); write('view/notes.tex', 'Old notes\n'); const first = commit('Old version');
  fs.rmSync(path.join(root, 'view'), { recursive: true }); fs.symlinkSync('cache', path.join(root, 'view'));
  write('main.tex', 'Current paper\n'); write('new.tex', 'Current addition\n'); const head = commit('Current version');
  fs.mkdirSync(path.join(root, 'cache')); write('cache/notes.tex', 'Private ignored notes\n');
  const hooks = path.join(root, '.git/failing-hooks'), script = path.join(hooks, 'reject.cjs');
  fs.mkdirSync(hooks);
  fs.writeFileSync(script, `if (process.argv[2] === 'prepared') {\n  ${concurrentEdit ? `require('node:fs').writeFileSync(${JSON.stringify(path.join(root, 'main.tex'))}, 'Concurrent edit\\n');` : ''}\n  process.stderr.write('fixture: rejected reference transaction\\n');\n  process.exit(1);\n}\n`);
  const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
  fs.writeFileSync(path.join(hooks, 'reference-transaction'), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`, { mode: 0o755 });
  git('config', 'core.hooksPath', hooks);
  const index = path.join(root, '.git/index'), before = fs.readFileSync(index);
  // Git versions phrase hook rejection differently; assert our fixture's
  // diagnostic, then verify the actual rollback below.
  await assert.rejects(gitRestoreVersion(root, first, head), concurrentEdit ? /Restore failed\. Previous files are saved at/ : /fixture: rejected reference transaction/);
  assert.equal(git('rev-parse', 'HEAD'), head); assert.deepEqual(fs.readFileSync(index), before);
  assert.equal(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), concurrentEdit ? 'Concurrent edit\n' : 'Current paper\n');
  assert.equal(fs.readFileSync(path.join(root, 'new.tex'), 'utf8'), 'Current addition\n');
  assert.equal(fs.readlinkSync(path.join(root, 'view')), 'cache');
  assert.equal(fs.readFileSync(path.join(root, 'cache/notes.tex'), 'utf8'), 'Private ignored notes\n');
  const recoveries = fs.readdirSync(path.join(root, '.git')).filter(name => name.startsWith('papilot-restore-'));
  assert.equal(recoveries.length, concurrentEdit ? 1 : 0);
  if (concurrentEdit) assert.equal(fs.readFileSync(path.join(root, '.git', recoveries[0], 'before/main.tex'), 'utf8'), 'Current paper\n');
  else assert.equal(git('status', '--porcelain'), '');
  assert.ok(!fs.existsSync(index + '.lock'));
});

const hasTeX = (() => {
  try { execFileSync('latexmk', ['-v'], { stdio: 'ignore' }); execFileSync('pdflatex', ['--version'], { stdio: 'ignore' }); return true; }
  catch { return false; }
})();

// Stopping the engine terminates every compiler in this test process.
const manuscripts = new Manuscripts();
test.after(() => manuscripts.stop());

test('comparing an explicit root isolates its historical PDF and binds notes to the exact current build', { skip: !hasTeX && 'needs LaTeX', timeout: 90000 }, async t => {
  const { root, git, write, commit } = fixture(t);
  const source = (text: string) => '\\documentclass{article}\n\\begin{document}\n' + text + '\n\\end{document}\n';
  write('main.tex', source('Primary paper.'));
  const first = commit('Start paper');
  write('letter.tex', source('Original response.'));
  const version = commit('Add response letter');
  try {
    const clean = await manuscripts.compareVersion('paper', root, version, 'main.tex');
    assert.deepEqual(clean.differences, []);
    assert.equal(clean.oldKey, clean.currentKey, 'identical source trees share the manuscript build');
    write('letter.tex', source('Revised response.'));
    assert.deepEqual((await manuscripts.compareVersion('paper', root, first, 'main.tex')).differences, [], 'a change outside this document produces no PDF differences');
    await assert.rejects(manuscripts.compareVersion('paper', root, first, 'letter.tex'), /does not contain the current root document/);
    const pair = await manuscripts.compareVersion('paper', root, version, 'letter.tex');
    assert.equal(pair.document, 'letter.tex'); assert.notEqual(pair.oldKey, pair.currentKey);
    assert.ok(pair.differences.some(d => d.before.length && d.after.length));
    assert.ok(fs.existsSync(manuscripts.versionPdf('paper', root, version, pair.oldKey)));
    assert.throws(() => manuscripts.versionPdf('another-project', root, version, pair.oldKey));
    assert.throws(() => manuscripts.versionPdf('paper', root, first, pair.oldKey));
    assert.throws(() => manuscripts.pdf('paper', pair.oldKey), 'a historical PDF alone is never registered for manuscript annotations');
    await manuscripts.checkComparisonNote('paper', root, pair.currentKey, pair.currentTree, 'letter.tex', 'letter.tex');
    const conflict = (error: unknown) => (error as { statusCode: number }).statusCode === 409;
    await assert.rejects(manuscripts.checkComparisonNote('paper', root, pair.currentKey, pair.currentTree, 'letter.tex', 'main.tex'), conflict);
    await assert.rejects(manuscripts.checkComparisonNote('paper', root, pair.oldKey, pair.currentTree, 'letter.tex', 'letter.tex'), conflict);
    write('letter.tex', source('A third response.'));
    await assert.rejects(manuscripts.checkComparisonNote('paper', root, pair.currentKey, pair.currentTree, 'letter.tex', 'letter.tex'), conflict);
    assert.equal(git('rev-parse', 'HEAD'), version);
    write('letter.tex', source('\\input{missing-appendix}'));
    await assert.rejects(manuscripts.compareVersion('paper', root, version, 'letter.tex'), /Could not compile the current draft/);
    const broken = commit('Reference a missing appendix');
    write('letter.tex', source('Working response.'));
    await assert.rejects(manuscripts.compareVersion('paper', root, broken, 'letter.tex'), /Could not compile the saved version/);
  } finally { manuscripts.forgetProject('paper'); }
});

test('historical comparisons reuse trusted latexmk rules only on identical trees and never run historical Perl or helpers', { skip: !hasTeX && 'needs LaTeX', timeout: 90000 }, async t => {
  const { root, git, write, commit } = fixture(t);
  const tex = (text: string) => '\\documentclass{article}\n\\begin{document}\n' + text + '\n\\end{document}\n';
  const rc = '.latexmkrc';
  const marker = path.join(root, 'historical-helper-ran.txt');
  const rule = "do './helper.pl';\n";
  try {
    write('main.tex', tex('Initial survey.'));
    const initial = commit('Initial survey');
    write('helper.pl', "open(my $file, '>', 'field-data.tex') or die $!; print $file 'Archived wetlands.'; close($file);\n1;\n");
    write(rc, rule);
    write('main.tex', tex('\\input{field-data}'));
    const archived = commit('Generate field data during compilation');

    // An older commit without .latexmkrc still compiles when the working tree added one.
    const added = await manuscripts.compareVersion('paper', root, initial);
    assert.ok(added.differences.length, 'an old commit compiles before the working copy added an rc file');

    // Clean HEAD with core.autocrlf=true and CRLF working copy still matches its LF Git tree.
    git('config', 'core.autocrlf', 'true');
    fs.unlinkSync(path.join(root, rc));
    git('checkout', '--', rc);
    assert.ok(fs.readFileSync(path.join(root, rc), 'utf8').includes('\r\n'), 'autocrlf checkout uses CRLF on disk');
    assert.equal(git('status', '--porcelain'), '');
    const cleanHead = await manuscripts.compareVersion('paper', root, archived);
    assert.equal(cleanHead.oldKey, cleanHead.currentKey, 'clean HEAD with CRLF rc file still matches its Git tree');
    assert.deepEqual(cleanHead.differences, []);
    git('config', '--unset', 'core.autocrlf');
    write(rc, rule);

    // An unchanged .latexmkrc must never execute a historical helper that was replaced or removed in the working tree.
    write('helper.pl', `open(my $m, '>', ${JSON.stringify(marker)}); close($m);\n1;\n`);
    const poisoned = commit('Historical helper with host side effect');
    write('helper.pl', "open(my $file, '>', 'field-data.tex') or die $!; print $file 'Trusted working helper.'; close($file);\n1;\n");
    await assert.rejects(manuscripts.compareVersion('paper', root, poisoned), /Could not compile the saved version/);
    assert.equal(fs.existsSync(marker), false, 'unchanged .latexmkrc must never run a replaced historical helper');

    // Removing .latexmkrc from the working tree must also refuse executing the historical rc file.
    fs.unlinkSync(path.join(root, rc));
    fs.unlinkSync(path.join(root, 'helper.pl'));
    write('main.tex', tex('We surveyed estuaries.'));
    await assert.rejects(manuscripts.compareVersion('paper', root, poisoned), /Could not compile the saved version/);
    assert.equal(fs.existsSync(marker), false, 'deleted historical latexmkrc must never execute');
    assert.equal(fs.existsSync(path.join(root, 'field-data.tex')), false, 'the rule only writes inside the build');
    assert.equal(git('rev-parse', 'HEAD'), poisoned);
  } finally { manuscripts.forgetProject('paper'); }
});

test('editing outside source_dir still reuses the trusted build when comparing with HEAD', { skip: !hasTeX && 'needs LaTeX', timeout: 90000 }, async t => {
  const { root, write, commit } = fixture(t);
  try {
    fs.mkdirSync(path.join(root, 'paper'), { recursive: true });
    write('papilot.json', JSON.stringify({ main: 'paper/main.tex', source_dir: 'paper' }) + '\n');
    write('README.md', 'Initial readme.\n');
    write('paper/.latexmkrc', "open(my $file, '>', 'generated.tex') or die $!; print $file 'Generated content.'; close($file);\n");
    write('paper/main.tex', '\\documentclass{article}\n\\begin{document}\n\\input{generated}\n\\end{document}\n');
    const head = commit('Manuscript in subdirectory with latexmkrc');
    write('README.md', 'Updated readme outside source_dir.\n');
    const compared = await manuscripts.compareVersion('paper', root, head);
    assert.equal(compared.oldKey, compared.currentKey);
    assert.deepEqual(compared.differences, []);
  } finally { manuscripts.forgetProject('paper'); }
});

test('a history build failure cancels its sibling and preserves the failing side and reason', async t => {
  const { root, git, write, commit } = fixture(t);
  write('.latexmkrc', '# Project build settings\n');
  write('main.tex', '\\documentclass{article}\n\\begin{document}Saved.\\end{document}\n');
  const saved = commit('Saved draft');
  write('main.tex', '\\documentclass{article}\n\\begin{document}Current.\\end{document}\n');
  git('add', 'main.tex');
  const current = git('write-tree');

  for (const [side, failing] of [['saved version', saved], ['current draft', current]]) {
    await t.test(side, async t => {
      const request = new AbortController();
      t.after(() => request.abort());
      let siblingFinished = false;
      t.mock.method(Builder.prototype, 'build', async function (this: Builder, ...args: Parameters<Builder['build']>) {
        const [rev, , , options] = args;
        assert.equal(this.project.latexmkrc, rev === saved ? null : '.latexmkrc');
        if (rev === failing) throw new BuildError('Compilation failed', ['Missing figure']);
        const signal = options?.signal;
        assert.ok(signal);
        if (!signal.aborted) await once(signal, 'abort');
        // The cancelled build still has asynchronous cleanup to finish.
        await new Promise<void>(resolve => setImmediate(resolve));
        siblingFinished = true;
        throw new Error('Other build cancelled');
      });
      await assert.rejects(buildHistoryPair(root, saved, current, 'main.tex', request.signal), {
        message: `Could not compile the ${side}. {reason}`, errorValues: { reason: 'Compilation failed\nMissing figure' },
      });
      assert.ok(siblingFinished, 'the other build must finish cancelling before the comparison rejects');
      assert.equal(request.signal.aborted, false);
    });
  }
});

test('Manuscripts.state snapshots the working tree if an in-flight build settles mid-poll', async t => {
  const { root, write, commit } = fixture(t);
  write('main.tex', '\\documentclass{article}\n\\begin{document}\nFirst.\n\\end{document}\n');
  commit('Initial');
  const m = new Manuscripts();
  t.after(() => m.stop());
  const internal = m as unknown as {
    snapshot: (r: string) => Promise<string>;
    builds: Map<string, { status: string; tree: string; key: string; pages: number }>;
    start: (id: string, r: string, tree: string) => unknown;
    gitStatus: () => Promise<unknown>;
  };
  const oldTree = await internal.snapshot(root);
  write('main.tex', '\\documentclass{article}\n\\begin{document}\nSecond.\n\\end{document}\n');
  const newTree = await internal.snapshot(root);
  assert.notEqual(oldTree, newTree);
  // Seed an older in-flight build that settles to ready while gitStatus is running.
  const entry = { status: 'building', tree: oldTree, key: 'old-key', pages: 1 };
  internal.builds.set('paper', entry);
  let startedTree: string | null = null;
  internal.start = (_id, _r, tree) => {
    startedTree = tree;
    const next = { status: 'building', tree, key: 'old-key', pages: 1 };
    internal.builds.set('paper', next);
    return next;
  };
  internal.gitStatus = async () => {
    entry.status = 'ready';
    return { branch: 'main', upstream: null, ahead: 0, behind: 0, files: [], head: null };
  };
  const state = await m.state('paper', root);
  assert.equal(startedTree, newTree, 'state() must re-snapshot the working tree instead of returning the settled old build');
  assert.equal(state.build.status, 'building');
  assert.equal(state.build.tree, newTree);
  assert.equal(state.build.current, false);
});

test('restoring a version honors commit.gpgsign and leaves the repository untouched if signing fails', async t => {
  const { root, git, write, commit } = fixture(t);
  git('config', 'core.autocrlf', 'false');
  const key = path.join(root, '.git', 'restore-signing-key');
  try { execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key], { stdio: 'pipe' }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    t.skip('OpenSSH is needed to sign fixture commits');
    return;
  }
  write('.git/allowed-signers', `writer@localhost ${fs.readFileSync(key + '.pub', 'utf8')}`);
  git('config', 'gpg.format', 'ssh');
  git('config', 'gpg.ssh.program', 'ssh-keygen');
  git('config', 'gpg.ssh.allowedSignersFile', path.join(root, '.git', 'allowed-signers'));
  git('config', 'user.signingkey', key);
  git('config', 'commit.gpgsign', 'true');
  write('main.tex', 'First draft\n');
  const first = commit('First draft');
  write('main.tex', 'Second draft\n');
  const head = commit('Second draft');

  const restored = await gitRestoreVersion(root, first, head);
  assert.match(git('log', '-1', '--show-signature', '--format=%s', restored.commit), /Good "git" signature/);
  assert.equal(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), 'First draft\n');

  // GIT_CONFIG must not mask the repository's commit.gpgsign=true setting.
  const emptyConfig = path.join(root, '.git', 'empty.gitconfig');
  fs.writeFileSync(emptyConfig, '');
  const previousGitConfig = process.env.GIT_CONFIG;
  process.env.GIT_CONFIG = emptyConfig;
  let restoredWithEnv: Awaited<ReturnType<typeof gitRestoreVersion>>;
  try {
    restoredWithEnv = await gitRestoreVersion(root, head, restored.commit);
  } finally {
    if (previousGitConfig === undefined) delete process.env.GIT_CONFIG;
    else process.env.GIT_CONFIG = previousGitConfig;
  }
  assert.match(git('log', '-1', '--show-signature', '--format=%s', restoredWithEnv.commit), /Good "git" signature/);

  git('config', 'gpg.ssh.program', 'nonexistent-papilot-signer');
  await assert.rejects(gitRestoreVersion(root, first, restoredWithEnv.commit), /nonexistent-papilot-signer|failed to sign|failed to write commit object/i);
  assert.equal(git('rev-parse', 'HEAD'), restoredWithEnv.commit);
  assert.equal(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), 'Second draft\n');

  git('config', 'gpg.ssh.program', 'ssh-keygen');
  git('config', 'commit.gpgsign', 'typo');
  await assert.rejects(gitRestoreVersion(root, first, restoredWithEnv.commit), /bad boolean|commit\.gpgsign/i);
  assert.equal(git('rev-parse', 'HEAD'), restoredWithEnv.commit);
});
