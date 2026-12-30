import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { repositoryFiles } from '../src/server/repository-files.ts';
import { workingTree } from '../src/server/manuscript.ts';
import { Repo } from '../engine/src/core/git.ts';

const PDF = Buffer.from('%PDF-1.4\nfigure\n');

function repoFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-ignored-fig-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '-q');
  fs.writeFileSync(path.join(root, '.gitignore'), '*.pdf\n*.log\nbuild/\n');
  fs.mkdirSync(path.join(root, 'figures'), { recursive: true });
  fs.mkdirSync(path.join(root, 'build'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'main.tex'),
    '\\documentclass{article}\n\\usepackage{graphicx}\n\\begin{document}\n\\includegraphics{figures/plot}\n\\end{document}\n',
  );
  fs.writeFileSync(path.join(root, 'figures/plot.pdf'), PDF);
  fs.writeFileSync(path.join(root, 'figures/photo.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  fs.writeFileSync(path.join(root, 'build/main.pdf'), PDF);
  fs.writeFileSync(path.join(root, 'draft.log'), 'log output');
  git('add', 'main.tex', '.gitignore');
  git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'init');
  return { root, git, close: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('git-ignored LaTeX figures appear in the file tree and compilation snapshots', async () => {
  const f = repoFixture();
  try {
    const paths = (await repositoryFiles(f.root)).map(item => item.path);
    assert.ok(paths.includes('figures/plot.pdf'), 'ignored PDF figure is listed for the file tree');
    assert.ok(paths.includes('figures/photo.png'), 'ignored raster figure is listed for the file tree');
    assert.ok(!paths.includes('build/main.pdf'), 'ignored build PDF stays out of the tree');
    assert.ok(!paths.includes('draft.log'), 'ignored logs stay out of the tree');

    const tree = await workingTree(f.root);
    assert.deepEqual(execFileSync('git', ['show', `${tree}:figures/plot.pdf`], { cwd: f.root }), PDF);
    assert.throws(() => f.git('show', `${tree}:build/main.pdf`), /exists on disk/);

    const repo = new Repo(f.root);
    const snapshot = repo.snapshot(['']);
    assert.ok(repo.blob(snapshot, 'figures/plot.pdf'), 'engine snapshot includes the ignored PDF figure');
    assert.equal(repo.blob(snapshot, 'build/main.pdf'), null, 'engine snapshot keeps build output out');
  } finally { f.close(); }
});