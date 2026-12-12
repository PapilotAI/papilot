import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { buildInputTree, freezeBuildInputs } from '../engine/src/core/build-inputs.ts';
import { loadProject, writeSettings } from '../engine/src/core/config.ts';
import { Repo } from '../engine/src/core/git.ts';
import { Changes } from '../src/server/changes.ts';
import { buildHistoryPair } from '../src/server/history-build.ts';
import { Manuscripts } from '../src/server/manuscript.ts';

const main = 'papers/draft/main.tex';

function fixture(t: test.TestContext, source: string, files: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-build-inputs-'));
  const root = path.join(dir, 'repo');
  fs.mkdirSync(root);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const write = (name: string, content: string | Uint8Array) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  write('.gitignore', '/output/\n');
  write(main, source);
  for (const [name, text] of Object.entries(files)) write(name, text);
  const repo = new Repo(root);
  repo.run(['init', '-q', '-b', 'main']);
  repo.run(['add', '--all']);
  repo.run(['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Paper']);
  writeSettings(root, { main, source_dir: '', engine: 'pdflatex' });
  return { dir, root, repo, write, project: loadProject(root), tree: repo.treeId('HEAD') };
}

test('the build snapshot borrows literal ignored graphics from reachable TeX and keeps ordinary Git history intact', async t => {
  const f = fixture(t, String.raw`\begin{document}
    \panelimage{../../output/setup geometry.pdf}{0.02}{0.98}
    \graphicspath{{../../output/figures/}}
    \includegraphics{phase}
    \input{section}
    \includegraphics{../../../outside.pdf}
    \includegraphics{../../.git/private.pdf}
    \includegraphics{../../output/linked/private.pdf}
    % \includegraphics{../../output/comment.pdf}
    \end{document}`, {
    'papers/draft/section.tex': String.raw`\figuremacro{../../output/table plot.pdf}{A}`,
    'papers/other.tex': String.raw`\includegraphics{../output/unrelated.pdf}`,
  });
  const expected = ['output/figures/phase.png', 'output/setup geometry.pdf', 'output/table plot.pdf'];
  for (const name of [...expected, 'output/unrelated.pdf', 'output/comment.pdf']) f.write(name, name + '\r\n');
  f.write('.gitattributes', '*.pdf text eol=lf\n');
  f.write('.git/private.pdf', 'Git metadata');
  const outside = path.join(f.dir, 'linked');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'private.pdf'), 'outside the paper');
  fs.symlinkSync(outside, path.join(f.root, 'output', 'linked'), 'junction');
  const before = f.repo.text(['ls-files', '--stage']);
  const withAssets = await buildInputTree(f.project, f.repo, f.tree);
  assert.deepEqual(f.repo.files(withAssets, 'output').sort(), expected);
  assert.equal(f.repo.text(['ls-files', '--stage']), before);
  assert.deepEqual(f.repo.files('HEAD', 'output'), []);
  assert.equal(await buildInputTree(f.project, f.repo, f.tree), withAssets, 'same references and bytes keep the same tree');
  f.write('output/setup geometry.pdf', 'a regenerated figure');
  const changed = await buildInputTree(f.project, f.repo, f.tree);
  assert.notEqual(changed, withAssets);
  assert.equal(f.repo.blob(withAssets, 'output/setup geometry.pdf')!.toString(), 'output/setup geometry.pdf\r\n');
  assert.equal(f.repo.blob(changed, 'output/setup geometry.pdf')!.toString(), 'a regenerated figure');
  fs.renameSync(path.join(f.root, 'output', 'setup geometry.pdf'), path.join(f.root, 'output', 'removed.pdf'));
  assert.equal(f.repo.blob(await buildInputTree(f.project, f.repo, f.tree), 'output/setup geometry.pdf'), null);
});

test('round inputs keep the same bytes after regeneration, and a pruned live snapshot can be rebuilt', async t => {
  const f = fixture(t, String.raw`\panelimage{../../output/figure.pdf}`);
  const figure = 'output/figure.pdf';
  f.write(figure, 'first');
  const original = await buildInputTree(f.project, f.repo, f.tree);
  const frozen = await freezeBuildInputs(f.project, f.repo, [f.tree]);
  assert.ok(frozen);
  f.repo.updateRef('refs/papilot/test-frozen-inputs', frozen);
  f.write(figure, 'second version');
  const live = await buildInputTree(f.project, f.repo, f.tree);
  assert.notEqual(live, original);
  assert.equal(await buildInputTree(f.project, f.repo, f.tree, frozen), original);
  f.repo.run(['gc', '--prune=now']);
  const updatedSource = await f.repo.treeWithAsync(f.tree, { [main]: Buffer.from(String.raw`\panelimage{../../output/figure.pdf} \relax`) });
  const [afterPrune, concurrent] = await Promise.all([
    buildInputTree(f.project, f.repo, updatedSource),
    buildInputTree(f.project, f.repo, updatedSource),
  ]);
  assert.equal(concurrent, afterPrune);
  assert.equal(f.repo.blob(afterPrune, figure)!.toString(), 'second version');
  assert.equal(await buildInputTree(f.project, f.repo, f.tree), live);
  assert.equal(f.repo.blob(live, figure)!.toString(), 'second version');
  assert.equal(f.repo.blob(await buildInputTree(f.project, f.repo, f.tree, frozen), figure)!.toString(), 'first');
});

test('recognizes dotted names, lists and root graphics paths without treating prose as assets', async t => {
  const f = fixture(t, String.raw`\documentclass{article}
\graphicspath{{../..}}
\includegraphics{output/fig0.5}
\bibliography{../../output/refs.2026, ../../output/a.bib, ../../output/b.bib}
\texttt{../../output/data.csv}
\caption{See \emph{../../output/data.csv} and \includegraphics{../../output/nested.pdf}}
\href{../../output/private.pdf}{../../output/label.pdf}
\caption{../../output/xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx.pdf}
\panelimage{../../output/yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy.pdf}`);
  const expected = ['output/a.bib', 'output/b.bib', 'output/fig0.5.pdf', 'output/nested.pdf', 'output/refs.2026.bib'];
  for (const file of [...expected, 'output/data.csv', 'output/private.pdf', 'output/label.pdf']) f.write(file, file);
  const tree = await buildInputTree(f.project, f.repo, f.tree);
  assert.deepEqual(f.repo.files(tree, 'output').sort(), expected);
  assert.equal((await f.repo.ignoredFiles([])).size, 0);
});

test('a case-only edit reuses one frozen object under each revision’s spelling', async t => {
  const f = fixture(t, '\\includegraphics{../../output/Fig.pdf}');
  f.repo.run(['config', 'core.ignorecase', 'true']);
  f.write('output/Fig.pdf', 'same');
  f.write(main, '\\includegraphics{../../output/fig.pdf}');
  f.repo.run(['add', main]);
  const after = f.repo.text(['write-tree']);
  const frozen = await freezeBuildInputs(f.project, f.repo, [f.tree, after]);
  assert.ok(frozen);
  assert.deepEqual(f.repo.files(frozen, 'output'), ['output/Fig.pdf']);
  const tree = await buildInputTree(f.project, f.repo, after, frozen);
  assert.deepEqual(f.repo.files(tree, 'output'), ['output/fig.pdf']);
});

const hasTex = (() => {
  try {
    execFileSync('pdflatex', ['--version'], { stdio: 'ignore' });
    execFileSync('latexmk', ['-v'], { stdio: 'ignore' });
    return true;
  } catch { return false; }
})();

test('the live manuscript compiles and refreshes an ignored figure without a Git change', { skip: !hasTex && 'needs latexmk and pdflatex', timeout: 90000 }, async t => {
  const f = fixture(t, String.raw`\documentclass{article}
\usepackage{graphicx}
\newcommand{\panelimage}[1]{\includegraphics[width=20mm]{#1}}
\begin{document}
\panelimage{../../output/figure.pdf}
\end{document}`);
  const manuscripts = new Manuscripts();
  const { PDFDocument } = await import('mupdf');
  function figure(color: string) {
    const pdf = new PDFDocument();
    try {
      pdf.insertPage(-1, pdf.addPage([0, 0, 30, 30], 0, {}, `${color} rg 0 0 30 30 re f`));
      f.write('output/figure.pdf', pdf.saveToBuffer('compress').asUint8Array());
    } finally { pdf.destroy(); }
  }
  async function built() {
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
      const { build } = await manuscripts.state('paper', f.root);
      if (build.status !== 'building') {
        assert.equal(build.status, 'ready', build.error);
        assert.equal(build.problems?.errors ?? 0, 0, JSON.stringify(await manuscripts.problems('paper')));
        return build;
      }
      await delay(60);
    }
    assert.fail('Compilation did not finish.');
  }
  try {
    figure('1 0 0');
    const old = await built();
    let refreshes = 0;
    manuscripts.on('change', () => { refreshes++; });
    await manuscripts.refresh('paper', f.root);
    assert.equal(refreshes, 0, 'refresh does not rebuild an unchanged augmented tree');
    figure('0 0 1');
    await manuscripts.refresh('paper', f.root);
    assert.ok(refreshes > 0, 'refresh starts a build without waiting for a state request');
    const fresh = await built();
    assert.notEqual(fresh.key, old.key);
    assert.notEqual(fresh.tree, old.tree);
    assert.notDeepEqual(fs.readFileSync(manuscripts.pdf('paper', fresh.key!)), fs.readFileSync(manuscripts.pdf('paper', old.key!)));
    assert.deepEqual(f.repo.files('HEAD', 'output'), []);
    assert.equal(f.repo.text(['status', '--porcelain']), '');
    const pair = await buildHistoryPair(f.root, 'HEAD', f.tree);
    assert.equal(pair.currentTree, fresh.tree);
    assert.equal(pair.old.key, pair.current.key);

    const changes = new Changes(path.join(f.dir, 'changes'));
    const source = fs.readFileSync(path.join(f.root, main), 'utf8');
    f.write(main, source.replace('\\begin{document}', '\\begin{document} Revised.'));
    async function nextRound(previous: number) {
      for (let i = 0; i < 180; i++) {
        const page = await changes.state('paper', f.root, 'token');
        assert.notEqual(page.state, 'build_failed', JSON.stringify(page.job));
        if (page.latest && page.latest > previous) return page.latest;
        await delay(150);
      }
      assert.fail('Comparison did not refresh after regenerating the figure.');
    }
    const first = await nextRound(0);
    figure('0 1 0');
    assert.ok(await nextRound(first) > first);
  } finally { await manuscripts.stop(); }
});
