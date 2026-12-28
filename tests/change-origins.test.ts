import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { changeOrigins, parseHunks } from '../src/server/change-origins.ts';
import { Repo } from '../engine/src/core/git.ts';
import { diffUnits } from '../engine/src/core/changes.ts';
import { Fixture, METHOD, fakeRound } from '../engine/tests/ts/helpers.ts';
import type { Task } from '../src/shared.ts';

const paper = [
  '\\section{Design}',
  'A rope is a binary tree whose leaves hold short strings.',
  'Finding a character takes $O(d)$ steps.',
  '',
  'Rebalancing is cheap enough to run after every few hundred edits.',
  'Old nodes are never modified, so undo is almost free.',
  '',
].join('\n');

function repo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-origins-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'A', GIT_AUTHOR_EMAIL: 'a@localhost', GIT_COMMITTER_NAME: 'A', GIT_COMMITTER_EMAIL: 'a@localhost' } }).trim();
  git('init', '-q');
  fs.writeFileSync(path.join(root, 'paper.tex'), paper);
  git('add', '.'); git('commit', '-qm', 'Paper');
  return { root, git };
}
// The working tree as a tree object, as the Uncommitted view snapshots it.
function snapshot(root: string) {
  const index = path.join(root, '.git', 'snapshot-index'), env = { ...process.env, GIT_INDEX_FILE: index };
  execFileSync('git', ['add', '-A'], { cwd: root, env });
  return execFileSync('git', ['write-tree'], { cwd: root, env, encoding: 'utf8' }).trim();
}
const task = (id: string, from: string, accepted: string, extra: Partial<Task> = {}) =>
  ({ id, title: `Task ${id}`, projectId: 'p', updatedAt: 1, delivery: { mode: 'workspace', from, accepted }, ...extra }) as Task;

test('applied task edits are labelled in Uncommitted, the author\'s own edits are not', async () => {
  const { root, git } = repo();
  try {
    const head = git('rev-parse', 'HEAD^{tree}');
    // The task's accepted result: one word-level and one whole-line edit.
    const accepted = paper.replace('takes $O(d)$ steps.', 'takes at most $d$ comparisons.').replace('Rebalancing is cheap enough to run after every few hundred edits.\n', '');
    fs.writeFileSync(path.join(root, 'paper.tex'), accepted);
    const acceptedTree = snapshot(root);
    // Applied to the folder, then the author edits another line by hand.
    fs.writeFileSync(path.join(root, 'paper.tex'), accepted.replace('so undo is almost free.', 'so undo costs nothing.'));
    const after = snapshot(root);
    const units = diffUnits(new Repo(root), head, after, () => false);
    assert.equal(units.length, 3, JSON.stringify(units.map(unit => [unit.old_text, unit.new_text])));
    const origins = await changeOrigins(root, head, after, units, [task('t1', head, acceptedTree)]);
    const labelled = (text: string) => units.find(unit => unit.old_text.includes(text) || unit.new_text.includes(text))!;
    assert.deepEqual(origins[labelled('comparisons').id], [{ task: 't1', title: 'Task t1' }]);
    assert.deepEqual(origins[labelled('Rebalancing').id], [{ task: 't1', title: 'Task t1' }]);
    assert.equal(origins[labelled('costs nothing').id], undefined, 'the author\'s own edit stays unlabelled');
    // Reworded by the author after applying: no longer the task's wording.
    fs.writeFileSync(path.join(root, 'paper.tex'), accepted.replace('at most $d$ comparisons', 'at most $d$ steps'));
    const edited = snapshot(root), reworded = diffUnits(new Repo(root), head, edited, () => false);
    assert.deepEqual(await changeOrigins(root, head, edited, reworded, [task('t1', head, acceptedTree)]), Object.fromEntries(
      reworded.filter(unit => unit.old_text.includes('Rebalancing')).map(unit => [unit.id, [{ task: 't1', title: 'Task t1' }]])));
    // Committed or pending deliveries, branches and archived tasks have nothing left here.
    for (const other of [{ delivery: { mode: 'commit' as const, from: head, accepted: acceptedTree } }, { delivery: { mode: 'workspace' as const, from: head, accepted: acceptedTree, pending: true } },
      { delivery: { mode: 'workspace' as const, accepted: acceptedTree } }, { archivedAt: 5 }])
      assert.deepEqual(await changeOrigins(root, head, after, units, [task('t2', head, acceptedTree, other)]), {});
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('origins use literal file names even with custom Git diff prefixes and quoting', async () => {
  const { root, git } = repo();
  try {
    git('config', 'diff.noprefix', 'true');
    git('config', 'core.quotePath', 'true');
    const files = ['正文.tex', 'my file.tex', 'part[1].tex'];
    if (process.platform !== 'win32') files.push('my "draft".tex');
    for (const file of files) fs.writeFileSync(path.join(root, file), paper);
    git('add', '.'); git('commit', '-qm', 'More files');
    const head = git('rev-parse', 'HEAD^{tree}');
    for (const file of files) fs.writeFileSync(path.join(root, file), paper.replace('short strings', 'small strings'));
    const tree = snapshot(root), units = diffUnits(new Repo(root), head, tree, () => false);
    assert.equal(units.length, files.length);
    const origins = await changeOrigins(root, head, tree, units, [task('t1', head, tree)]);
    for (const unit of units) assert.equal(origins[unit.id]?.[0].task, 't1', unit.file);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

const preface = 'First.\nSecond.\nThird.\nFourth.\nFifth.\n';
for (const first of ['insertion', 'edit']) test(`origins survive five lines added above another task's edit (${first} first)`, async () => {
  const { root, git } = repo();
  try {
    const head = git('rev-parse', 'HEAD^{tree}');
    const save = (text: string) => { fs.writeFileSync(path.join(root, 'paper.tex'), text); return snapshot(root); };
    const edited = paper.replace('almost free', 'inexpensive');
    const insertion = save(preface + paper), edit = save(edited), after = save(preface + edited);
    const units = diffUnits(new Repo(root), head, after);
    assert.equal(units.length, 2);
    const [second, early, late] = first === 'insertion' ? ['edit', insertion, edit] : ['insertion', edit, insertion];
    const expected = { [units[0].id]: [{ task: 'insertion', title: 'Task insertion' }], [units[1].id]: [{ task: 'edit', title: 'Task edit' }] };
    // The second task can start before or after the first one is applied.
    for (const [from, accepted] of [[head, late], [early, after]]) {
      const tasks = [task(first, head, early), task(second, from, accepted, { updatedAt: 2 })];
      assert.deepEqual(await changeOrigins(root, head, after, units, tasks), expected);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a repeated insertion is attributed only at its original position after a line shift', async () => {
  const { root, git } = repo();
  try {
    const head = git('rev-parse', 'HEAD^{tree}'), file = path.join(root, 'paper.tex');
    const insertion = 'A new paragraph.\n';
    fs.writeFileSync(file, paper.replace('Rebalancing', insertion + 'Rebalancing'));
    const accepted = snapshot(root);
    fs.writeFileSync(file, preface + paper.replace('Rebalancing', insertion + 'Rebalancing') + insertion);
    const after = snapshot(root), units = diffUnits(new Repo(root), head, after);
    assert.equal(units.length, 3);
    assert.deepEqual(await changeOrigins(root, head, after, units, [task('insert', head, accepted)]), {
      [units[1].id]: [{ task: 'insert', title: 'Task insert' }],
    });
    // A single added line cannot also account for an author's duplicate.
    fs.writeFileSync(file, paper.replace('Rebalancing', insertion + insertion + 'Rebalancing'));
    const doubled = snapshot(root);
    assert.deepEqual(await changeOrigins(root, head, doubled, diffUnits(new Repo(root), head, doubled), [task('insert', head, accepted)]), {});
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('deleting earlier lines keeps the origin of an insertion at the end of a file without a final newline', async () => {
  const { root, git } = repo();
  try {
    const head = git('rev-parse', 'HEAD^{tree}'), file = path.join(root, 'paper.tex');
    fs.writeFileSync(file, paper + 'Closing paragraph.');
    const accepted = snapshot(root);
    fs.writeFileSync(file, paper.slice(paper.indexOf('\n') + 1) + 'Closing paragraph.');
    const after = snapshot(root), units = diffUnits(new Repo(root), head, after);
    assert.equal(units.length, 2);
    assert.deepEqual(await changeOrigins(root, head, after, units, [task('end', head, accepted)]), {
      [units[1].id]: [{ task: 'end', title: 'Task end' }],
    });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

for (const first of ['workspace', 'commit'] as const) test(`an uncommitted edit keeps its origin across delivery modes (${first} first)`, async () => {
  const disk = new Fixture(), app = disk.app();
  try {
    const review = app.tasks.create('mixed', 'Two rounds', [], ['paper'], true);
    const deliver = async (mode: 'workspace' | 'commit') => {
      const round = fakeRound(app, review.name);
      await app.review.decide(review.name, { id: mode, round: round.number, action: 'accept', changes: round.units.map(unit => unit.id) });
      return (await app.delivery.apply(review.name, false, mode, 'Revise method')).delivery!;
    };
    disk.edit(review, METHOD, 'Detail sentence 15.', 'First revision.');
    const earlier = await deliver(first);
    if (first === 'workspace') disk.edit(review, METHOD, 'Method sentence 0.', preface + 'Method sentence 0.');
    else disk.edit(review, METHOD, 'First revision.', 'Final revision.');
    const delivery = await deliver(first === 'workspace' ? 'commit' : 'workspace');
    if (first === 'commit') assert.equal(delivery.from, earlier.accepted);
    const head = disk.repo.treeId('HEAD'), after = snapshot(disk.root), units = diffUnits(disk.repo, head, after);
    assert.equal(units.length, 1);
    const origins = await changeOrigins(disk.root, head, after, units, [{ id: review.name, title: review.title, delivery } as Task]);
    assert.deepEqual(origins[units[0].id], [{ task: review.name, title: review.title }]);
  } finally { await disk.close(); }
});

test('the same edit made by hand in a different passage stays unlabelled', async () => {
  const { root, git } = repo();
  try {
    const file = path.join(root, 'paper.tex'), repeated = paper + paper;
    fs.writeFileSync(file, repeated);
    git('commit', '-qam', 'Repeated passages');
    const head = git('rev-parse', 'HEAD^{tree}');
    fs.writeFileSync(file, repeated.replace('short strings', 'small strings'));
    const accepted = snapshot(root);
    fs.writeFileSync(file, repeated.replaceAll('short strings', 'small strings'));
    const after = snapshot(root), units = diffUnits(new Repo(root), head, after, () => false);
    assert.equal(units.length, 2);
    assert.deepEqual(await changeOrigins(root, head, after, units, [task('t1', head, accepted)]), {
      [units[0].id]: [{ task: 't1', title: 'Task t1' }],
    });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the latest applied task wins when two made the same edit', async () => {
  const { root, git } = repo();
  try {
    const head = git('rev-parse', 'HEAD^{tree}');
    fs.writeFileSync(path.join(root, 'paper.tex'), paper.replace('short strings', 'small strings'));
    const tree = snapshot(root), units = diffUnits(new Repo(root), head, tree, () => false);
    const origins = await changeOrigins(root, head, tree, units, [task('old', head, tree, { updatedAt: 1 }), task('new', head, tree, { updatedAt: 2 })]);
    assert.deepEqual(origins[units[0].id]?.map(origin => origin.task), ['new']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('tasks applied one after another to the same passage label their change together', async () => {
  const { root, git } = repo();
  try {
    const head = git('rev-parse', 'HEAD^{tree}');
    // The first task rewords one line; the second, measured from the first's
    // result, rewrites it again with the line before. Git sees one change.
    const first = paper.replace('Finding a character takes $O(d)$ steps.', 'Finding a character takes at most $d$ comparisons.');
    fs.writeFileSync(path.join(root, 'paper.tex'), first);
    const firstTree = snapshot(root);
    const second = first.replace('A rope is a binary tree whose leaves hold short strings.\nFinding a character takes at most $d$ comparisons.', 'A rope keeps short strings in the leaves of a binary tree.\nFinding a character takes at most $d$ comparisons, one per level.');
    fs.writeFileSync(path.join(root, 'paper.tex'), second);
    const after = snapshot(root), units = diffUnits(new Repo(root), head, after, () => false);
    assert.equal(units.length, 1, JSON.stringify(units.map(unit => [unit.old_text, unit.new_text])));
    const tasks = [task('t1', head, firstTree, { updatedAt: 1 }), task('t2', firstTree, after, { updatedAt: 2 })];
    assert.deepEqual((await changeOrigins(root, head, after, units, tasks))[units[0].id]?.map(origin => origin.task), ['t2', 't1']);
    // The author's own wording inside that passage leaves it unlabelled.
    fs.writeFileSync(path.join(root, 'paper.tex'), second.replace('one per level', 'one per tree level'));
    const edited = snapshot(root), mixed = diffUnits(new Repo(root), head, edited, () => false);
    assert.deepEqual(await changeOrigins(root, head, edited, mixed, tasks), {});
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('task passages are read line by line from a zero-context diff', () => {
  assert.deepEqual(parseHunks('--- a/x\n+++ b/x\n@@ -2 +2 @@\n-old line\r\n+new line\n@@ -5,0 +6 @@\n+added\n'), [
    { removed: { start: 2, lines: ['old line'] }, added: { start: 2, lines: ['new line'] } },
    { removed: { start: 5, lines: [] }, added: { start: 6, lines: ['added'] } },
  ]);
});

for (const mode of ['workspace', 'commit'] as const) test(`apply, sync, then ${mode} preserves only the task's uncommitted origins`, async () => {
  const disk = new Fixture(), app = disk.app();
  try {
    const review = app.tasks.create('origin', 'Review', [], ['paper'], true);
    const deliver = async (destination: 'workspace' | 'commit') => {
      const round = fakeRound(app, review.name);
      await app.review.decide(review.name, { id: String(round.number), round: round.number, action: 'accept', changes: round.units.map(unit => unit.id) });
      return (await app.delivery.apply(review.name, false, destination, 'Revise method')).delivery!;
    };
    disk.edit(review, METHOD, 'Method sentence 2.', 'Earlier task edit.');
    await deliver('workspace');
    disk.write('paper/main.tex', disk.read('paper/main.tex').replace('Intro sentence 3.', 'Manuscript edit.'));
    assert.equal((await app.sync.sync(review.name)).status, 'synced');
    disk.edit(review, METHOD, 'Detail sentence 15.', 'Later task edit.');
    const delivery = await deliver(mode);
    const head = disk.repo.treeId('HEAD'), after = snapshot(disk.root), units = diffUnits(disk.repo, head, after);
    const origins = await changeOrigins(disk.root, head, after, units, [{ id: review.name, title: review.title, delivery } as Task]);
    assert.equal(units.filter(unit => unit.file === METHOD).length, mode === 'commit' ? 1 : 2);
    assert.ok(units.some(unit => unit.file === 'paper/main.tex'));
    for (const unit of units) assert.deepEqual(origins[unit.id], unit.file === METHOD ? [{ task: review.name, title: review.title }] : undefined);
  } finally { await disk.close(); }
});
