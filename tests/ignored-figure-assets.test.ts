import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { repositoryFiles } from '../src/server/repository-files.ts';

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
  return { root, close: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('git-ignored LaTeX figures appear in the file tree', async () => {
  const f = repoFixture();
  try {
    const paths = (await repositoryFiles(f.root)).map(item => item.path);
    assert.ok(paths.includes('figures/plot.pdf'), 'ignored PDF figure is listed for the file tree');
    assert.ok(paths.includes('figures/photo.png'), 'ignored raster figure is listed for the file tree');
    assert.ok(!paths.includes('build/main.pdf'), 'ignored build PDF stays out of the tree');
    assert.ok(!paths.includes('draft.log'), 'ignored logs stay out of the tree');
  } finally { f.close(); }
});