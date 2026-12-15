import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EditorState, type TransactionSpec } from '@codemirror/state';
import { CompletionContext, type Completion } from '@codemirror/autocomplete';
import type { EditorView } from '@codemirror/view';
import {
  completionModeFor,
  findOpenEnvironment,
  isEnvironmentClosed,
  latexCompletionSource,
  scanBufferLabels,
  scanBufferMacros,
  shouldActivateAfterCompletion,
} from '../src/web/source-completions.ts';
import { extractTexLabels, extractTexMacros, sourceCompletions } from '../src/server/manuscript-completions.ts';
import { Store } from '../src/server/store.ts';
import { Workspace } from '../src/server/workspace.ts';
import { Manuscripts } from '../src/server/manuscript.ts';
import { buildApp, gitQueue } from '../src/server/app.ts';
import { AGENT_IDS, type SourceCompletionContext } from '../src/shared.ts';

const SAMPLE_CONTEXT: SourceCompletionContext = {
  bibliography: [
    { key: 'vaswani2017', title: 'Attention Is All You Need', author: 'Vaswani et al.', year: '2017' },
    { key: 'devlin2019', title: 'BERT: Pre-training of Deep Bidirectional Transformers', author: 'Devlin et al.', year: '2019' },
    { key: 'knuth1984', title: 'The TeXbook', author: 'Knuth', year: '1984' },
  ],
  labels: [
    { label: 'sec:intro', file: 'sections/intro.tex', line: 1 },
    { label: 'fig:arch', file: 'sections/method.tex', line: 14 },
    { label: 'eq:loss', file: 'sections/method.tex', line: 28 },
  ],
  macros: [
    { name: '\\R' },
    { name: '\\norm', args: 1 },
    { name: '\\argmax' },
  ],
  figures: ['figures/arch.pdf', 'figures/plot.png', 'figures/diagram.svg'],
  texFiles: ['main.tex', 'sections/intro.tex', 'sections/method.tex'],
};

function query(doc: string, {
  pos = doc.length,
  explicit = false,
  file = 'sections/intro.tex',
  context = SAMPLE_CONTEXT as SourceCompletionContext | null,
} = {}) {
  const state = EditorState.create({ doc });
  const source = latexCompletionSource(() => context, () => file);
  return source(new CompletionContext(state, pos, explicit));
}

function applyCompletion(doc: string, completion: Completion, from: number, to: number) {
  let state = EditorState.create({ doc, selection: { anchor: to } });
  if (typeof completion.apply === 'function') {
    const fakeView = {
      get state() { return state; },
      dispatch(spec: TransactionSpec) { state = state.update(spec).state; },
    } as unknown as EditorView;
    completion.apply(fakeView, completion, from, to);
  } else {
    const insert = typeof completion.apply === 'string' ? completion.apply : completion.label;
    state = state.update({
      changes: { from, to, insert },
      selection: { anchor: from + insert.length },
    }).state;
  }
  return { doc: state.doc.toString(), cursor: state.selection.main.head };
}

test('plain English prose, escaped backslashes, comments, and non-markup files never trigger completions', () => {
  assert.equal(query('Pelicans glide smoothly over the water'), null);
  assert.equal(query('Pelicans glide smoothly', { explicit: true }), null);
  assert.equal(query('Line break\\\\'), null);
  assert.equal(query('Line break\\'), null, 'bare backslash does not auto-popup on typing');
  assert.equal(query('% \\cite{vas'), null, 'LaTeX comment does not auto-popup');
  assert.equal(query('% \\sec'), null);
  assert.equal(query('foo \\cite{vaswani2017} bar'), null, 'after closing brace does not popup');
  assert.equal(completionModeFor('refs.bib'), 'none');
  assert.equal(query('\\cite{', { file: 'refs.bib' }), null);
  assert.equal(query('\\section', { file: 'notes.md' }), null);
});

test('citation commands complete project bibliography keys including multi-key lists', () => {
  for (const prefix of ['\\cite{', '\\citep{', '\\citet{', '\\autocite{', '\\textcite{', '\\parencite{', '\\citep[see][p. 4]{']) {
    const res = query(prefix);
    assert.ok(res && 'options' in res, `${prefix} activates completion`);
    assert.equal(res.from, prefix.length);
    assert.deepEqual(res.options.map(o => o.label), ['vaswani2017', 'devlin2019', 'knuth1984']);
    assert.equal(res.options[0].detail, '2017 · Attention Is All You Need');
  }

  const multi = query('\\cite{vaswani2017, de');
  assert.ok(multi && 'options' in multi);
  assert.equal(multi.from, '\\cite{vaswani2017, '.length);
  assert.deepEqual(multi.options.map(o => o.label), ['devlin2019', 'knuth1984'], 'already-cited key is omitted');
});

test('reference commands merge live buffer labels with other project files and ignore comments', () => {
  const liveDoc = '\\section{Intro}\\label{sec:live-new}\n% \\label{sec:commented}\nAs shown in \\cref{';
  for (const cmd of ['\\ref{', '\\eqref{', '\\cref{', '\\Cref{', '\\autoref{', '\\pageref{', '\\nameref{']) {
    const doc = liveDoc.replace('\\cref{', cmd);
    const res = query(doc, { file: 'sections/intro.tex' });
    assert.ok(res && 'options' in res, `${cmd} activates completion`);
    const labels = res.options.map(o => o.label);
    assert.ok(labels.includes('sec:live-new'), 'live unsaved label is suggested immediately');
    assert.ok(!labels.includes('sec:commented'), 'commented label is ignored');
    assert.ok(!labels.includes('sec:intro'), 'stale server label for current file is replaced by live buffer scan');
    assert.ok(labels.includes('fig:arch'), 'label from another project file is included');
    assert.equal(res.options.find(o => o.label === 'fig:arch')?.detail, 'sections/method.tex');
  }

  // Fallback without server context still suggests live buffer labels.
  const offline = query('\\label{eq:local}\nSee \\eqref{', { context: null });
  assert.ok(offline && 'options' in offline);
  assert.deepEqual(offline.options.map(o => o.label), ['eq:local']);
});

test('includegraphics, input, and include complete project figure and TeX paths', () => {
  const fig = query('\\includegraphics[width=0.8\\linewidth]{fig');
  assert.ok(fig && 'options' in fig);
  assert.equal(fig.from, '\\includegraphics[width=0.8\\linewidth]{'.length);
  assert.deepEqual(fig.options.map(o => o.label), ['figures/arch.pdf', 'figures/plot.png', 'figures/diagram.svg']);

  const inp = query('\\input{', { file: 'main.tex' });
  assert.ok(inp && 'options' in inp);
  assert.deepEqual(inp.options.map(o => o.label), ['sections/intro.tex', 'sections/method.tex'], 'excludes current file');

  const inc = query('\\include{', { file: 'main.tex' });
  assert.ok(inc && 'options' in inc);
  const methodOption = inc.options.find(o => o.label === 'sections/method.tex')!;
  assert.equal(methodOption.apply, 'sections/method', '\\include strips .tex extension');
});

test('begin/end environments insert matching \\end{env} when unclosed and avoid duplication when closed', () => {
  const doc = '  \\begin{eq';
  const res = query(doc);
  assert.ok(res && 'options' in res);
  const eq = res.options.find(o => o.label === 'equation')!;
  assert.ok(eq);
  const inserted = applyCompletion(doc, eq, res.from, doc.length);
  assert.equal(inserted.doc, '  \\begin{equation}\n    \n  \\end{equation}');
  assert.equal(inserted.cursor, '  \\begin{equation}\n    '.length, 'cursor lands indented between begin and end');

  // When closing brace already exists right after cursor (\begin{al|}), do not duplicate `}`.
  const braced = '\\begin{al}';
  const bracedRes = query(braced, { pos: '\\begin{al'.length });
  assert.ok(bracedRes && 'options' in bracedRes);
  assert.ok(!bracedRes.options.some(o => o.label === 'al'), 'does not echo partial unfinished env name');
  const align = bracedRes.options.find(o => o.label === 'align')!;
  const bracedInserted = applyCompletion(braced, align, bracedRes.from, '\\begin{al'.length);
  assert.equal(bracedInserted.doc, '\\begin{align}\n  \n\\end{align}');

  // When matching \end{align} already exists below, do not insert a duplicate \end{align}.
  const alreadyClosed = '\\begin{al}\n  x = 1\n\\end{align}';
  const closedRes = query(alreadyClosed, { pos: '\\begin{al'.length });
  assert.ok(closedRes && 'options' in closedRes);
  const closedAlign = closedRes.options.find(o => o.label === 'align')!;
  const closedInserted = applyCompletion(alreadyClosed, closedAlign, closedRes.from, '\\begin{al'.length);
  assert.equal(closedInserted.doc, '\\begin{align}\n  x = 1\n\\end{align}');
  assert.equal(closedInserted.cursor, '\\begin{align}'.length);

  // \end{...} boosts the innermost unclosed environment.
  const endDoc = '\\begin{figure}\n  \\begin{center}\n    x\n  \\end{';
  assert.equal(findOpenEnvironment(endDoc.slice(0, endDoc.lastIndexOf('\\end{'))), 'center');
  assert.equal(isEnvironmentClosed('  x\n\\end{align}', 'align'), true);
  assert.equal(isEnvironmentClosed('\\begin{align}\n\\end{align}', 'align'), false);
  const endRes = query(endDoc);
  assert.ok(endRes && 'options' in endRes);
  const center = endRes.options.find(o => o.label === 'center')!;
  assert.equal(center.boost, 99);
  const endApplied = applyCompletion(endDoc, center, endRes.from, endDoc.length);
  assert.equal(endApplied.doc, '\\begin{figure}\n  \\begin{center}\n    x\n  \\end{center}');
});

test('LaTeX commands include curated commands plus project and live buffer custom macros', () => {
  const doc = '\\newcommand{\\myOp}[1]{\\mathbf{#1}}\n\\DeclareMathOperator{\\myLoss}{Loss}\n\\def\\myPair#1#2{(#1,#2)}\n\\my';
  const res = query(doc);
  assert.ok(res && 'options' in res);
  assert.equal(res.from, doc.length - 3);
  const labels = res.options.map(o => o.label);
  assert.ok(labels.includes('\\myOp'));
  assert.ok(labels.includes('\\myLoss'));
  assert.ok(labels.includes('\\myPair'));
  assert.ok(labels.includes('\\norm'), 'project macro included');
  assert.ok(labels.includes('\\section'), 'built-in command included');

  const myOp = res.options.find(o => o.label === '\\myOp')!;
  const applied = applyCompletion(doc, myOp, res.from, doc.length);
  assert.ok(applied.doc.endsWith('\\myOp{}'));
  assert.equal(applied.cursor, applied.doc.length - 1, 'cursor lands inside {} for 1-arg macro');

  // Explicit trigger on bare `\` opens commands.
  const explicitRes = query('\\', { explicit: true });
  assert.ok(explicitRes && 'options' in explicitRes && explicitRes.options.length > 20);

  assert.equal(shouldActivateAfterCompletion({ label: '\\cite' }), true);
  assert.equal(shouldActivateAfterCompletion({ label: '\\ref' }), true);
  assert.equal(shouldActivateAfterCompletion({ label: '\\begin' }), true);
  assert.equal(shouldActivateAfterCompletion({ label: '\\textbf' }), false);
});

test('Typst files complete @citations and #functions without triggering on email addresses', () => {
  const cite = query('As shown in @vas', { file: 'main.typ' });
  assert.ok(cite && 'options' in cite);
  assert.equal(cite.from, 'As shown in '.length);
  assert.deepEqual(cite.options.map(o => o.label), ['@vaswani2017', '@devlin2019', '@knuth1984']);

  assert.equal(query('Contact alice@example', { file: 'main.typ' }), null, 'email address does not trigger citation popup');
  assert.equal(query('// @vas', { file: 'main.typ' }), null, 'Typst line comment does not trigger popup');

  const fn = query('#fig', { file: 'main.typ' });
  assert.ok(fn && 'options' in fn);
  assert.ok(fn.options.some(o => o.label === '#figure'));
  assert.equal(query('#', { file: 'main.typ' }), null);
  assert.ok(query('#', { file: 'main.typ', explicit: true }));
});

test('buffer label and macro scanners match server scanners on comments and definitions', () => {
  const tex = [
    '% \\label{ignored} \\newcommand{\\ignored}{x}',
    '\\section{Methods}\\label{sec:methods}',
    '\\newcommand*{\\vecx}[1]{\\mathbf{#1}}',
    '\\renewcommand{\\foo}[2]{#1+#2}',
    '\\DeclareMathOperator*{\\softmax}{softmax}',
    '\\def\\internal@macro{secret}',
    '\\def\\pair#1#2{(#1,#2)}',
  ].join('\n');
  assert.deepEqual(extractTexLabels(tex, 'a.tex'), [{ label: 'sec:methods', file: 'a.tex', line: 2 }]);
  assert.deepEqual(scanBufferLabels(tex, 'a.tex'), [{ label: 'sec:methods', file: 'a.tex', line: 2 }]);
  const expectedMacros = [
    { name: '\\vecx', args: 1 },
    { name: '\\foo', args: 2 },
    { name: '\\softmax' },
    { name: '\\pair', args: 2 },
  ];
  assert.deepEqual(extractTexMacros(tex), expectedMacros);
  assert.deepEqual(scanBufferMacros(tex), expectedMacros);
});

test('server sourceCompletions scans bib, Hayagriva yaml, labels, macros, figures, and enforces symlink/gitignore guards', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-completions-'));
  const root = path.join(temp, 'paper');
  const outside = path.join(temp, 'outside');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  try {
    fs.mkdirSync(path.join(root, 'sections'), { recursive: true });
    fs.mkdirSync(path.join(root, 'figures'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    fs.writeFileSync(path.join(root, '.gitignore'), 'ignored/\n');
    fs.mkdirSync(path.join(root, 'ignored'), { recursive: true });
    fs.writeFileSync(path.join(root, 'ignored/secret.tex'), '\\label{sec:ignored}\n');

    fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n\\newcommand{\\myVec}[1]{\\mathbf{#1}}\n\\begin{document}\n\\input{sections/intro}\n\\end{document}\n');
    fs.writeFileSync(path.join(root, 'sections/intro.tex'), '\\section{Intro}\\label{sec:intro}\n% \\label{sec:commented}\n');
    fs.writeFileSync(path.join(root, 'macros.sty'), '\\DeclareMathOperator{\\diag}{diag}\n\\def\\@priv{1}\n');
    fs.writeFileSync(path.join(root, 'refs.bib'), '@article{smith2024,\n  author = {Jane Smith and Bob Doe},\n  title = {{Fast} {LaTeX} Editing},\n  year = {2024}\n}\n');
    fs.writeFileSync(path.join(root, 'typst-refs.yml'), 'typst2025:\n  type: article\n  title: Modern Typesetting\n  author: Ada Lovelace\n  date: 2025-03\n');
    fs.writeFileSync(path.join(root, 'config.yml'), 'theme: dark\nport: 3000\n');
    fs.writeFileSync(path.join(root, 'figures/chart.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    fs.writeFileSync(path.join(outside, 'leak.tex'), '\\label{sec:leaked}\n');
    fs.writeFileSync(path.join(outside, 'leak.bib'), '@misc{leaked2024, title={Secret}}\n');
    if (process.platform !== 'win32') {
      fs.symlinkSync(path.join(outside, 'leak.tex'), path.join(root, 'leak.tex'));
      fs.symlinkSync(path.join(outside, 'leak.bib'), path.join(root, 'leak.bib'));
    }

    git('init', '-q');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@localhost');
    git('add', '.gitignore', 'main.tex', 'sections/intro.tex', 'macros.sty', 'refs.bib', 'typst-refs.yml', 'config.yml', 'figures/chart.png');
    git('commit', '-qm', 'Initial');

    const result = await sourceCompletions(root);
    assert.deepEqual(result.bibliography, [
      { key: 'smith2024', title: 'Fast LaTeX Editing', author: 'Smith & Doe', year: '2024' },
      { key: 'typst2025', title: 'Modern Typesetting', author: 'Lovelace', year: '2025' },
    ]);
    assert.deepEqual(result.labels, [{ label: 'sec:intro', file: 'sections/intro.tex', line: 1 }]);
    assert.deepEqual(result.macros, [
      { name: '\\diag' },
      { name: '\\myVec', args: 1 },
    ]);
    assert.deepEqual(result.figures, ['figures/chart.png']);
    assert.deepEqual(result.texFiles, ['main.tex', 'sections/intro.tex']);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('GET /api/projects/:id/manuscript/completions scopes to project and task worktree cleanly', async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-completions-api-'));
  const rootA = path.join(temp, 'paper-a');
  const worktreeA = path.join(temp, 'worktree-a');
  const rootB = path.join(temp, 'paper-b');
  fs.mkdirSync(rootA, { recursive: true });
  fs.mkdirSync(worktreeA, { recursive: true });
  fs.mkdirSync(rootB, { recursive: true });
  fs.writeFileSync(path.join(rootA, 'main.tex'), '\\label{sec:main}\n');
  fs.writeFileSync(path.join(worktreeA, 'main.tex'), '\\label{sec:task-branch}\n');
  fs.writeFileSync(path.join(rootB, 'main.tex'), '\\label{sec:other-project}\n');

  class InertAgent extends EventEmitter { ready = false; close() {} }
  const store = new Store(path.join(temp, 'state.sqlite3'));
  const manuscripts = new Manuscripts();
  const noReview = async () => { throw new Error('no review'); };
  const workspace = new Workspace(store, new InertAgent() as never, noReview, Object.fromEntries(AGENT_IDS.filter(id => id !== 'codex').map(id => [id, new InertAgent()])) as never);
  store.saveProject({ id: 'proj-a', name: 'Paper A', path: rootA, createdAt: 1 });
  store.saveProject({ id: 'proj-b', name: 'Paper B', path: rootB, createdAt: 1 });
  store.saveTask({ id: 'task-a', projectId: 'proj-a', name: 'task-a', title: 'Task A', instructions: '', worktree: worktreeA, threadId: null, turnId: null, model: null, status: 'idle', createdAt: 1, updatedAt: 1, feedbackCursor: 0, error: null, review: null });
  store.saveTask({ id: 'task-b', projectId: 'proj-b', name: 'task-b', title: 'Task B', instructions: '', worktree: rootB, threadId: null, turnId: null, model: null, status: 'idle', createdAt: 1, updatedAt: 1, feedbackCursor: 0, error: null, review: null });

  const headers = { host: '127.0.0.1:7274', origin: 'http://127.0.0.1:7274', 'x-papilot-token': 'test-token' };
  const server = await buildApp({
    store,
    workspace,
    manuscripts,
    listener: { kind: 'local', port: 7274, publicOrigin: '', owner: '' },
    csrf: 'test-token',
    serialGit: gitQueue(),
    dist: null,
    version: '0.17.2',
    connectReview: noReview,
  });
  try {
    const projectRes = await server.inject({ method: 'GET', url: '/api/projects/proj-a/manuscript/completions', headers });
    assert.equal(projectRes.statusCode, 200);
    assert.deepEqual(projectRes.json().labels, [{ label: 'sec:main', file: 'main.tex', line: 1 }]);

    const taskRes = await server.inject({ method: 'GET', url: '/api/projects/proj-a/manuscript/completions?taskId=task-a', headers });
    assert.equal(taskRes.statusCode, 200);
    assert.deepEqual(taskRes.json().labels, [{ label: 'sec:task-branch', file: 'main.tex', line: 1 }]);

    const crossProjectRes = await server.inject({ method: 'GET', url: '/api/projects/proj-a/manuscript/completions?taskId=task-b', headers });
    assert.equal(crossProjectRes.statusCode, 403);
  } finally {
    await server.close();
    workspace.close();
    store.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
