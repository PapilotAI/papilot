import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { Repo } from '../engine/src/core/git.ts';

const tex = ['latexmk', 'pdflatex'].every(command => spawnSync(command, ['--version'], { stdio: 'ignore' }).status === 0);
const needsTex = { skip: !tex && 'needs latexmk and pdflatex', timeout: 180000 };

function fixture(t: TestContext, main: string) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-bench-test-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const paper = path.join(base, 'paper'), doc = path.join(paper, 'doc'), report = path.join(base, 'report.json');
  fs.mkdirSync(doc, { recursive: true });
  fs.writeFileSync(path.join(doc, 'main.tex'), main);
  const run = (...args: string[]) => spawnSync(process.execPath, [
    '--import', 'tsx', 'scripts/bench-compile.ts', '--paper', paper, '--concurrency', '1', '--json', report, ...args,
  ], { encoding: 'utf8', timeout: 150000 });
  return { paper, doc, report, run };
}

test('the compile benchmark edits a body input and keeps tracked figures ignored by a fresh Git index', needsTex, async t => {
  const { paper, doc, report, run } = fixture(t, String.raw`\documentclass{article}
\input{preamble}
\begin{document}
% \input{preamble}
\input{chapter}
\includegraphics[width=1cm]{figure.pdf}
\end{document}
`);
  fs.writeFileSync(path.join(doc, 'preamble.tex'), '\\usepackage{graphicx}\n');
  // All modes must see the same inputs even when a project customizes latexmk.
  fs.writeFileSync(path.join(doc, '.latexmkrc'), 'die "unexpected project configuration";\n');
  const chapter = path.join(doc, 'chapter.tex'), text = 'Body text.\n\\endinput\n';
  fs.writeFileSync(chapter, text);
  const figure = await PDFDocument.create();
  figure.addPage([20, 20]);
  fs.writeFileSync(path.join(doc, 'figure.pdf'), await figure.save());
  fs.writeFileSync(path.join(paper, '.gitignore'), '*.pdf\n');
  const repo = new Repo(paper);
  repo.run(['init', '-q']);
  repo.run(['add', '-f', '.']);
  repo.run(['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '--no-gpg-sign', '-qm', 'Fixture']);
  const index = fs.readFileSync(path.join(paper, '.git/index'));

  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const { paper: input, results } = JSON.parse(fs.readFileSync(report, 'utf8'));
  assert.equal(input.editedFile, 'doc/chapter.tex');
  assert.deepEqual(results.slice(0, 3).map((item: { mode: string }) => item.mode), ['papilot-builder', 'latexmk-parallel', 'pdflatex-direct']);
  assert.equal(results[0].jobs[0].estimatedOverheadMs % 100, 0);
  assert.match(result.stdout, /Overhead\(s\)/);
  assert.equal(fs.readFileSync(chapter, 'utf8'), text);
  assert.deepEqual(fs.readFileSync(path.join(paper, '.git/index')), index);
  assert.equal(fs.existsSync(path.join(doc, 'build')), false);
});

test('the compile benchmark rejects a recovered PDF with compiler errors', needsTex, t => {
  const { run, report } = fixture(t, String.raw`\documentclass{article}
\begin{document}
Recoverable text. \undefinedBenchmarkCommand
\end{document}
`);
  const result = run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Papilot build reported errors:[\s\S]*Undefined control sequence/);
  assert.equal(fs.existsSync(report), false);
});

test('the compile benchmark rejects a PDF missing the edit marker', needsTex, t => {
  const { run, doc, report } = fixture(t, String.raw`\documentclass{article}
\begin{document}
Only the main file is compiled.
\end{document}
`);
  fs.writeFileSync(path.join(doc, 'unused.tex'), 'Unused.\n');
  const result = run('--file', 'doc/unused.tex');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /did not contain expected edit marker/);
  assert.equal(fs.existsSync(report), false);
});
