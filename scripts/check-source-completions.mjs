// Context-aware LaTeX code completion in the CodeMirror source editor:
// verifies \cite{, \ref{ (including live unsaved labels), \begin{ (inserting
// matching \end{env}, including nested same-name environments), command
// acceptance retriggering argument popups (\cit + Tab, \beg + Enter),
// backslash parity (\\cite{ and \\begin{ never trigger), no-spam on prose,
// loading the bibliography lazily in Markdown, Escape dismissing the popup
// before closing a clean source panel, light/dark styling, and pop-out windows.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chromium, expect } from './playwright.mjs';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-source-completions-'));
process.env.PAPILOT_DATA = path.join(temp, 'data');
delete process.env.PAPILOT_DESKTOP;
const [{ Store }, { Workspace }, { Manuscripts }, { buildApp, gitQueue }, { Updates }, { AGENT_IDS }] = await Promise.all([
  import('../src/server/store.ts'), import('../src/server/workspace.ts'), import('../src/server/manuscript.ts'),
  import('../src/server/app.ts'), import('../src/server/updates.ts'), import('../src/shared.ts'),
]);
class InertAgent extends EventEmitter { ready = false; close() {} }
const root = path.join(temp, 'paper');
const intro = path.join(root, 'sections/intro.tex');
const method = path.join(root, 'sections/method.tex');
const notes = path.join(root, 'notes.md');
const git = (...args) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();

fs.mkdirSync(path.join(root, 'sections'), { recursive: true });
fs.writeFileSync(path.join(root, 'sample.typ'), 'See @key.\n');
fs.writeFileSync(path.join(root, 'more.bib'), '% original\n');
fs.writeFileSync(path.join(root, 'duplicate.bib'), '% original\n');
fs.writeFileSync(path.join(root, 'legacy.bib'), '% current\n');
fs.writeFileSync(path.join(root, 'locked.tex'), 'Read only. \\cite{coast');
fs.mkdirSync(path.join(root, 'figures'), { recursive: true });
fs.writeFileSync(
  path.join(root, 'main.tex'),
  [
    '\\documentclass{article}',
    '\\newcommand{\\myScore}[1]{\\mathbf{#1}}',
    '\\begin{document}',
    '\\input{sections/method.tex}',
    '\\includegraphics{figures/plot.png}',
    '\\cite{vasbad}',
    '\\end{document}',
    '',
  ].join('\n'),
);
fs.writeFileSync(
  intro,
  '\\section{Introduction}\\label{sec:intro}\nPelicans glide over calm water.\n\n',
);
fs.writeFileSync(
  method,
  '\\section{Method}\\label{sec:method}\nSee \\cite{} for details.\n',
);
fs.writeFileSync(
  notes,
  '# Draft Notes\nSome markdown notes.\n',
);
fs.writeFileSync(
  path.join(root, 'refs.bib'),
  [
    '@inproceedings{vaswani2017,',
    '  author = {Ashish Vaswani and Noam Shazeer and Niki Parmar},',
    '  title = {{Attention Is All You Need}},',
    '  year = {2017}',
    '}',
    '@inproceedings{devlin2019,',
    '  author = {Jacob Devlin and Ming-Wei Chang and Kenton Lee},',
    '  title = {{BERT}: Pre-training of Deep Bidirectional Transformers},',
    '  year = {2019}',
    '}',
  ].join('\n') + '\n',
);
fs.writeFileSync(
  path.join(root, 'figures/arch.pdf'),
  Buffer.from('%PDF-1.4\n%%EOF\n'),
);
fs.writeFileSync(
  path.join(root, 'figures/plot.png'),
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'),
);
git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost');
git('add', '.'); git('commit', '-qm', 'Paper');

fs.mkdirSync(process.env.PAPILOT_DATA, { recursive: true });
const store = new Store(path.join(process.env.PAPILOT_DATA, 'state.sqlite3')), manuscripts = new Manuscripts();
const noReview = async () => { throw new Error('No review engine in this check'); };
const workspace = new Workspace(store, new InertAgent(), noReview, Object.fromEntries(AGENT_IDS.filter(id => id !== 'codex').map(id => [id, new InertAgent()])));
store.saveProject({ id: 'paper', name: 'Pelican paper', path: root, createdAt: Date.now() });
const listener = { kind: 'local', port: 0, publicOrigin: '', owner: '' };
const updates = new Updates({ root: process.cwd(), data: process.env.PAPILOT_DATA, version: '0.17.2', port: 0, supported: false, busy: () => false, shutdown() {}, latest: async () => '0.17.2' });
const { Library } = await import('../src/server/library.ts');
const library = new Library(path.join(process.env.PAPILOT_DATA, 'library'), { findZotero: () => null });
const server = await buildApp({ store, workspace, manuscripts, listener, csrf: 'source-completions-test', serialGit: gitQueue(), dist: path.resolve('dist'), version: '0.17.2', connectReview: noReview, updates, library });
await server.listen({ host: '127.0.0.1', port: 0 }); listener.port = server.server.address().port;
const origin = `http://127.0.0.1:${listener.port}`;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1280, height: 900 } });
const page = await context.newPage();
page.setDefaultTimeout(20000);
const errors = [];
let completionsRequests = 0;
const watch = target => {
  target.on('pageerror', error => errors.push(error.message));
  target.on('console', message => {
    if (message.type() === 'error' && !(/\/(w1\/bibliography|manuscript\/source)$/.test(message.location().url) && /409|400/.test(message.text()))) errors.push(message.text());
  });
};
watch(page);
const work = { workId: 'w1', key: 'chen2026', hasPdf: true, title: 'A long study of coastal bird migration · 沿海鸟类迁徙研究', authors: ['Lin Chen'], year: 2026, venue: 'Ecology' };
const writes = [], lookups = [];
let releaseWrite, fail = false, bibliography = ['refs.bib', 'more.bib'];
const delayed = Promise.withResolvers();
await context.route('**/manuscript/source?file=locked.tex', async route => {
  const source = await route.fetch();
  await route.fulfill({ json: { ...await source.json(), readOnly: true } });
});
await context.route('**/library/citable?*', async route => {
  const q = new URL(route.request().url()).searchParams.get('q');
  lookups.push(q);
  await delayed.promise;
  await route.fulfill({ json: { works: !q || 'coast'.startsWith(q) ? [work] : [], files: bibliography } });
});
await context.route('**/library/works/w1/bibliography', async route => {
  const body = route.request().postDataJSON();
  writes.push(body);
  const gate = Promise.withResolvers();
  releaseWrite = gate.resolve;
  await gate.promise;
  await route.fulfill(fail ? { status: 409, json: { error: 'The bibliography changed.' } }
    : { json: { ...body, key: 'chen2026a', workId: 'w1', added: true } });
});
page.on('request', req => {
  if (new URL(req.url()).pathname === '/api/projects/paper/manuscript/completions') completionsRequests++;
});
page.on('response', response => { if (response.status() >= 500) errors.push(`${response.status()} ${response.url()}`); });
fs.mkdirSync('test-results', { recursive: true });
const shot = name => page.screenshot({ animations: 'disabled', path: `test-results/source-completions-${name}.png` });
const editorText = field => field.evaluate(content => [...content.querySelectorAll('.cm-line')].map(line => line.textContent).join('\n'));
let popup;

try {
  await page.addInitScript(() => { localStorage.setItem('papilot:project', 'paper'); localStorage.setItem('papilot:language', 'en'); });
  await page.goto(origin);

  const fileMenu = page.locator('.sidebar').getByRole('button', { name: /^Files/ });
  const files = page.getByRole('list', { name: 'Repository files' });
  const panel = page.locator('.source-panel');
  const field = panel.getByRole('textbox', { name: 'Edit source' });
  const tooltip = page.locator('.cm-tooltip-autocomplete');
  const tabs = page.getByRole('tablist', { name: 'Side panels' });

  // 0. Opening a Markdown file must NOT fire GET /manuscript/completions.
  await fileMenu.click();
  await files.getByRole('button', { name: 'notes.md', exact: true }).click();
  await expect(field).toContainText('Draft Notes');
  await page.waitForTimeout(250);
  assert.equal(completionsRequests, 0, 'Markdown file does not trigger manuscript/completions fetch');
  await field.click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type(' [@');
  await expect(tooltip).toContainText('@vaswani2017');
  await page.keyboard.press('Escape');
  await page.keyboard.press('ControlOrMeta+z');

  // Now open a LaTeX file: completions fetch runs once.
  const completionsLoaded = page.waitForResponse(res => res.status() === 200 && new URL(res.url()).pathname === '/api/projects/paper/manuscript/completions');
  await fileMenu.click();
  await files.getByRole('button', { name: 'sections', exact: true }).click();
  await files.getByRole('button', { name: 'intro.tex', exact: true }).click();
  await completionsLoaded;
  await expect(field).toContainText('Pelicans glide');

  // 1. Plain English prose and escaped line-break commands (\\cite{, \\begin{) must never trigger completions.
  await field.click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('Plain prose without markup.');
  await page.waitForTimeout(200);
  await expect(tooltip).toHaveCount(0);

  await page.keyboard.press('Enter');
  await page.keyboard.type('Line\\\\cite{');
  await page.waitForTimeout(200);
  await expect(tooltip).toHaveCount(0);

  await page.keyboard.press('Enter');
  await page.keyboard.type('Line\\\\begin{');
  await page.waitForTimeout(200);
  await expect(tooltip).toHaveCount(0);

  // 2. Accepting \cit via Tab inserts \cite{|} and immediately opens citation suggestions.
  await page.keyboard.press('Enter');
  await page.keyboard.type('\\cit');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText('\\cite');
  await page.waitForTimeout(100);
  await page.keyboard.press('Tab');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText('vaswani2017');
  await expect(tooltip).toContainText('2017 Attention Is All You Need');
  await expect(tooltip).toContainText('devlin2019');
  await expect.poll(() => lookups.length).toBeGreaterThan(0);
  await expect(tooltip).not.toContainText('chen2026');
  delayed.resolve();
  await expect(tooltip).toContainText('chen2026');
  await expect(tooltip).toContainText('Library');
  await expect(tooltip.locator('[role=option]').last()).toContainText('chen2026');
  await shot('cite-light');

  await page.emulateMedia({ colorScheme: 'dark' });
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
  await expect(tooltip).toBeVisible();
  await shot('cite-dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('light');

  // Filter & accept \cite{vaswani2017}.
  await page.keyboard.type('vas');
  await expect(tooltip.locator('li[role="option"]')).toHaveCount(1);
  await page.waitForTimeout(100);
  await page.keyboard.press('Enter');
  await expect(tooltip).toHaveCount(0);
  await expect.poll(() => editorText(field)).toContain('\\cite{vaswani2017}');

  // 3. \ref{ merges live unsaved labels from current buffer with labels from other files.
  await page.keyboard.press('End');
  await page.keyboard.type('\\label{sec:live}');
  await page.keyboard.press('Enter');
  await page.keyboard.type('\\ref{');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText('sec:live');
  await expect(tooltip).toContainText('sec:method');
  await expect(tooltip).toContainText('sections/method.tex');
  await page.keyboard.type('met');
  await expect(tooltip.locator('li[role="option"]')).toHaveCount(1);
  await page.waitForTimeout(100);
  await page.keyboard.press('Enter');
  await expect(tooltip).toHaveCount(0);
  await expect.poll(() => editorText(field)).toContain('\\ref{sec:method');

  // 4. Accepting \beg via Enter inserts \begin{|} and immediately opens environment suggestions,
  //    and nested same-name environments (inner itemize inside outer itemize) each get their own \end{itemize}.
  await page.keyboard.type('}');
  await page.keyboard.press('Enter');
  await page.keyboard.type('\\beg');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText('\\begin');
  await page.waitForTimeout(100);
  await page.keyboard.press('Enter');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText('figure');
  await page.keyboard.type('itemiz');
  await expect(tooltip).toContainText('itemize');
  await page.waitForTimeout(100);
  await page.keyboard.press('Enter');
  await expect(tooltip).toHaveCount(0);
  await page.keyboard.type('\\item outer');
  await page.keyboard.press('Enter');
  await page.keyboard.type('\\begin{itemiz');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText('itemize');
  await page.waitForTimeout(100);
  await page.keyboard.press('Enter');
  await expect(tooltip).toHaveCount(0);
  await page.keyboard.type('\\item inner');
  await expect.poll(() => editorText(field)).toContain(
    '\\begin{itemize}\n  \\item outer\n  \\begin{itemize}\n    \\item inner\n  \\end{itemize}\n\\end{itemize}',
  );

  // 5. Pop-out window: completions appear and Escape dismisses the popup without closing.
  const popOut = tabs.getByRole('button', { name: 'Open in a new window', exact: true });
  [popup] = await Promise.all([page.waitForEvent('popup'), popOut.click()]);
  watch(popup);
  await popup.setViewportSize({ width: 820, height: 700 });
  const outField = popup.getByRole('textbox', { name: 'Edit source' });
  const outTooltip = popup.locator('.cm-tooltip-autocomplete');
  await expect(outField).toContainText('\\end{itemize}');
  await outField.click();
  await popup.keyboard.press('ControlOrMeta+End');
  await popup.keyboard.press('Enter');
  await popup.keyboard.type('\\cite{');
  await expect(outTooltip).toBeVisible();
  await expect(outTooltip).toContainText('vaswani2017');
  await expect(outTooltip).toContainText('chen2026');
  await popup.screenshot({ path: 'test-results/source-completions-popout.png' });
  await popup.keyboard.press('Escape');
  await expect(outTooltip).toHaveCount(0);
  assert.equal(popup.isClosed(), false);
  await popup.locator('.popout-source-header').getByRole('button', { name: 'Move back to the main window' }).click();
  await expect.poll(() => popup.isClosed()).toBe(true);

  // 6. Mid-token completion filtering & full-token replacement in real CodeMirror:
  //    prefix before cursor filters options while accepting replaces the full token suffix.
  await fileMenu.click();
  await files.getByRole('button', { name: 'main.tex', exact: true }).click();
  await expect(field).toContainText('\\includegraphics{figures/plot.png}');

  const moveCursorToLineOffset = async (lineText, offset) => {
    await field.locator('.cm-line', { hasText: lineText }).click();
    await page.keyboard.press('Home');
    for (let i = 0; i < offset; i++) await page.keyboard.press('ArrowRight');
  };

  // 6a. \includegraphics{fig|ures/plot.png} offers BOTH figures/plot.png and figures/arch.pdf.
  await moveCursorToLineOffset('\\includegraphics{figures/plot.png}', '\\includegraphics{fig'.length);
  await page.keyboard.press('Control+Space');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText('figures/plot.png');
  await expect(tooltip).toContainText('figures/arch.pdf');
  await page.waitForTimeout(100);
  await tooltip.locator('li[role="option"]', { hasText: 'figures/arch.pdf' }).click();
  await expect(tooltip).toHaveCount(0);
  await expect.poll(() => editorText(field)).toContain('\\includegraphics{figures/arch.pdf}');
  assert.ok(!(await editorText(field)).includes('plot.png'), 'mid-token figure replacement leaves no trailing suffix');

  // 6b. \input{sec|tions/method.tex} still offers sections/intro.tex and replaces the full path.
  await moveCursorToLineOffset('\\input{sections/method.tex}', '\\input{sec'.length);
  await page.keyboard.press('Control+Space');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText('sections/intro.tex');
  await page.waitForTimeout(100);
  await tooltip.locator('li[role="option"]', { hasText: 'sections/intro.tex' }).click();
  await expect(tooltip).toHaveCount(0);
  await expect.poll(() => editorText(field)).toContain('\\input{sections/intro.tex}');
  assert.ok(!(await editorText(field)).includes('method.tex'), 'mid-token input replacement leaves no trailing suffix');

  // 6c. \cite{vas|bad} still offers vaswani2017 and produces \cite{vaswani2017} with no leftover "bad".
  await moveCursorToLineOffset('\\cite{vasbad}', '\\cite{vas'.length);
  await page.keyboard.press('Control+Space');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText('vaswani2017');
  await page.waitForTimeout(100);
  await page.keyboard.press('Enter');
  await expect(tooltip).toHaveCount(0);
  await expect.poll(() => editorText(field)).toContain('\\cite{vaswani2017}');
  assert.ok(!(await editorText(field)).includes('bad'), 'mid-token citation replacement leaves no leftover suffix');

  // 7. On a CLEAN file (unsaved === false), Escape first closes an open completion
  // popup WITHOUT closing the source panel; a second Escape closes the panel.
  await fileMenu.click();
  await files.getByRole('button', { name: 'method.tex', exact: true }).click();
  await expect(field).toContainText('See \\cite{} for details.');
  await expect(tabs.locator('.panel-tab-close[data-dirty]')).toHaveCount(0);
  await field.locator('.cm-line', { hasText: 'See \\cite{}' }).click();
  await page.keyboard.press('Home');
  for (let i = 0; i < 'See \\cite{'.length; i++) await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Control+Space');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText('vaswani2017');
  await page.keyboard.press('Escape');
  await expect(tooltip).toHaveCount(0);
  await expect(panel, 'Escape dismisses autocomplete popup without closing clean source panel').toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel, 'a second Escape closes the clean source panel').toHaveCount(0);

  const openFile = async (name, type = true, target = page) => {
    await target.locator('.sidebar').getByRole('button', { name: /^Files/ }).click();
    await target.getByRole('list', { name: 'Repository files' }).getByRole('button', { name, exact: true }).click();
    await expect(target.locator('.source-panel-editor')).not.toHaveAttribute('data-loading', 'true');
    await target.getByRole('textbox', { name: 'Edit source' }).click();
    await target.keyboard.press('ControlOrMeta+End');
    if (type) await target.keyboard.press('Enter');
  };
  const draftAlert = panel.getByRole('alert').filter({ hasText: 'Load the current source' });
  const refused = async name => {
    const disk = fs.readFileSync(path.join(root, name), 'utf8');
    const response = page.waitForResponse(r => r.url().endsWith('/manuscript/source') && r.request().method() === 'POST', { timeout: 4000 });
    await field.press('ControlOrMeta+s');
    const result = await response;
    assert.equal(result.status(), 409);
    assert.equal(fs.readFileSync(path.join(root, name), 'utf8'), disk);
    await expect(draftAlert).toBeVisible();
    return result.request().postDataJSON();
  };
  const selectWork = async (prefix, keyboard = true) => {
    await page.keyboard.type(prefix + 'coast');
    const option = tooltip.getByRole('option').filter({ hasText: work.key });
    await expect(option).toBeVisible();
    await expect(tooltip).toContainText('Library');
    await page.waitForTimeout(100); // CodeMirror's interaction delay.
    if (keyboard) await page.keyboard.press('Enter');
    else await option.click();
  };
  await openFile('main.tex');
  await selectWork('\\citep{');
  await expect.poll(() => writes.length).toBe(1);
  assert.deepEqual(writes[0], { file: 'refs.bib', key: work.key, projectId: 'paper' });
  await page.keyboard.type('} and more');
  await page.keyboard.press('ControlOrMeta+Home');
  await page.keyboard.type('Earlier edit. ');
  releaseWrite();
  await expect.poll(() => editorText(field)).toContain('\\citep{chen2026a} and more');
  await expect(panel).toContainText('Added chen2026a to refs.bib.');
  await page.keyboard.type('Still here.');
  await expect(field).toContainText('Earlier edit. Still here.');

  // A replacement at the same position revokes the insertion.
  await page.keyboard.press('ControlOrMeta+End');
  await selectWork(' \\cite{', false);
  await expect.poll(() => writes.length).toBe(2);
  await page.keyboard.press('ControlOrMeta+Backspace');
  await page.keyboard.type('coauthor}');
  releaseWrite();
  await expect(panel).toContainText('wasn’t inserted');
  await expect(field).toContainText('\\cite{coauthor}');

  fail = true;
  await selectWork(' \\autocite{');
  await expect.poll(() => writes.length).toBe(3);
  releaseWrite();
  await expect(panel).toContainText('The bibliography changed.');
  await expect(field).toContainText('\\autocite{coast');
  fail = false;
  for (const [file, prefix, expected] of [['sample.typ', '@', '@chen2026a'], ['notes.md', '[@', '[@chen2026a']]) {
    await openFile(file);
    const count = writes.length;
    await selectWork(prefix);
    await expect.poll(() => writes.length).toBe(count + 1);
    releaseWrite();
    await expect(field).toContainText(expected);
  }
  bibliography = [];
  await openFile('sample.typ');
  const before = lookups.length;
  await page.keyboard.type('@coast');
  await expect.poll(() => lookups.slice(before)).toContain('coast');
  await expect(tooltip).toHaveCount(0);
  bibliography = ['refs.bib'];
  // Both the draft and the disk contain entry A. Disk also gained B.
  // The editor must keep the draft verbatim and never save A twice.
  const a = '\n@article{samekey, title={First}}\n';
  await openFile('duplicate.bib', false);
  await page.keyboard.insertText('% important draft' + a);
  const originalDraft = await editorText(field);
  await openFile('main.tex');
  fs.appendFileSync(path.join(root, 'duplicate.bib'), a + '\n@article{nextkey, title={Next}}\n');
  await openFile('duplicate.bib', false);
  assert.equal(await editorText(field), originalDraft);
  await refused('duplicate.bib');
  await shot('duplicate');
  await field.press('ControlOrMeta+z');
  await expect.poll(() => editorText(field)).toBe('% original\n');
  await field.press(process.platform === 'darwin' ? 'Meta+Shift+z' : 'Control+y');
  await expect.poll(() => editorText(field)).toBe(originalDraft);
  await refused('duplicate.bib');
  await panel.getByRole('button', { name: 'Load the current source' }).click();
  await expect(field).toContainText('nextkey');
  fs.appendFileSync(path.join(root, 'duplicate.bib'), '% clean update\n');
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('papilot:bibliography', { detail: { projectId: 'paper', file: 'duplicate.bib' } })));
  await expect(field).toContainText('clean update');

  // The bibliography can be opened and edited after the POST has left
  // the browser. Keep the draft's revision throughout the race.
  await openFile('main.tex');
  await selectWork('\\cite{');
  await expect.poll(() => writes.length).toBe(6);
  await openFile('refs.bib');
  await page.keyboard.type('% typed before the append');
  const written = page.waitForResponse(response => response.url().endsWith('/w1/bibliography'));
  fs.appendFileSync(path.join(root, 'refs.bib'), '\n@article{chen2026a,\n  title = {Coast}\n}\n');
  releaseWrite();
  await written;
  await page.keyboard.type(' and after');
  await expect(field).toContainText('% typed before the append and after');
  const beforeReopen = await refused('refs.bib');
  await openFile('main.tex');
  await openFile('refs.bib', false);
  await expect(field).toContainText('% typed before the append and after');
  await expect(field).not.toContainText('@article{chen2026a,');
  await expect(draftAlert).toContainText('The bibliography changed.');
  await shot('draft');
  await page.setViewportSize({ width: 390, height: 840 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
  await shot('draft-phone');
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: 'light' });
  assert.equal((await refused('refs.bib')).revision, beforeReopen.revision);
  await panel.getByRole('button', { name: 'Load the current source' }).click();
  await expect(field).toContainText('@article{chen2026a,');
  await openFile('main.tex');
  bibliography = ['more.bib'];
  await selectWork('\\cite{');
  await expect.poll(() => writes.length).toBe(7);
  await openFile('more.bib');
  await page.keyboard.type('% keep the full draft');
  await openFile('main.tex');
  fs.writeFileSync(path.join(root, 'more.bib'), '% coauthor edit\n@article{chen2026a, title={Coast}}\n');
  releaseWrite();
  await openFile('more.bib', false);
  await expect(field).toContainText('% keep the full draft');
  await expect(draftAlert).toContainText('changed');
  await shot('conflict');
  await page.setViewportSize({ width: 390, height: 840 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(draftAlert).toBeVisible();
  await shot('conflict-phone');
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.emulateMedia({ colorScheme: 'light' });
  await field.click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.press('Enter');
  await page.keyboard.type(' after reopening');
  await openFile('main.tex');
  await openFile('more.bib', false);
  await expect(field).toContainText('% keep the full draft after reopening');
  await expect(draftAlert).toContainText('changed');
  // A second window loads the current file. This window still owns its
  // original revision, including across file switches.
  const beforeReload = await refused('more.bib');
  const other = await context.newPage();
  await other.goto(origin);
  await openFile('more.bib', false, other);
  await other.getByRole('button', { name: 'Load the current source' }).click();
  await expect(other.getByRole('textbox', { name: 'Edit source' })).toContainText('coauthor edit');
  assert.equal((await refused('more.bib')).revision, beforeReload.revision);
  await expect(field).toContainText('after reopening');
  await other.getByRole('textbox', { name: 'Edit source' }).press('ControlOrMeta+End');
  await other.keyboard.type('% second window');
  await openFile('main.tex', false, other);
  await openFile('main.tex', false);
  await openFile('more.bib', false);
  await expect(field).toContainText('after reopening');
  await expect(field).not.toContainText('second window');
  // Text typed while the current file is on its way is not thrown away.
  let releaseRead, reading = false;
  const readGate = new Promise(resolve => { releaseRead = resolve; });
  const sourceRead = url => url.pathname.endsWith('/manuscript/source') && url.searchParams.get('file') === 'more.bib';
  await page.route(sourceRead, async route => { reading = true; await readGate; await route.continue(); });
  await panel.getByRole('button', { name: 'Load the current source' }).click();
  await expect.poll(() => reading).toBe(true);
  await field.press('ControlOrMeta+End');
  await page.keyboard.type(' while loading');
  const readDone = page.waitForResponse(response => sourceRead(new URL(response.url())));
  releaseRead();
  await readDone;
  await page.unroute(sourceRead);
  await expect(field).toContainText('after reopening while loading');
  await refused('more.bib');
  await panel.getByRole('button', { name: 'Load the current source' }).click();
  await expect(field).not.toContainText('after reopening');
  await expect(field).not.toContainText('second window');
  await openFile('more.bib', false, other);
  await expect(other.getByRole('textbox', { name: 'Edit source' })).toContainText('second window');
  await other.close();

  // Older drafts have no original text. Keep their text visible, but
  // never submit it over the current version.
  await page.evaluate(() => localStorage.setItem('papilot:source-draft:paper:legacy.bib',
    JSON.stringify({ revision: 'a'.repeat(64), text: '% legacy input', at: Date.now() })));
  await openFile('legacy.bib', false);
  await expect(field).toContainText('legacy input');
  await expect(draftAlert).toContainText('The bibliography changed.');
  await refused('legacy.bib');
  bibliography = ['refs.bib'];
  await openFile('refs.bib');
  await page.keyboard.type('% local unsaved change');
  await openFile('main.tex');
  await selectWork('\\cite{');
  await expect(panel).toContainText('Save your changes to refs.bib');
  assert.equal(writes.length, 7);
  assert.ok(!fs.readFileSync(path.join(root, 'refs.bib'), 'utf8').includes('local unsaved change'));
  // The library lookup may be skipped, but the typed key must stay intact.
  const limit = '𠮷'.repeat(1000);
  await field.press('Enter');
  await page.keyboard.insertText('\\cite{' + limit + '界');
  await page.keyboard.press('Control+Space');
  await expect(field).toContainText(limit + '界');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Control+Space');
  await expect.poll(() => lookups.at(-1)).toBe(limit);
  assert.ok(lookups.every(q => !q || Array.from(q).length <= 1000));
  const prior = lookups.length;
  await openFile('locked.tex');
  await expect(panel).toHaveAttribute('data-readonly', 'true');
  await page.keyboard.press('Control+Space');
  await page.waitForTimeout(300);
  assert.equal(lookups.length, prior);
  await expect(tooltip.getByText('Library')).toHaveCount(0);
  assert.equal(writes.length, 7);
  await openFile('sample.typ');
  for (const width of [820, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ colorScheme: width === 390 ? 'dark' : 'light' });
    await field.click();
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.type(' @');
    await expect(tooltip).toContainText('@chen2026');
    await expect(tooltip.getByRole('option').last()).toBeInViewport();
    await shot(width === 390 ? 'phone' : 'narrow');
    await page.keyboard.press('Escape');
  }

  assert.deepEqual(errors, []);
  console.log('PASS: Library citations in LaTeX, Typst and Markdown with delayed lookup, edits, conflicts, missing or unsaved bibliography and read-only source');
  console.log('PASS: source editor LaTeX completions trigger on \\cit+Tab, \\beg+Enter, nested same-name environments, \\ref{, ignore \\\\cite{/\\\\begin{ and prose, defer Markdown lookups until a citation, work in pop-out windows, and Escape dismisses the popup before closing the panel');
} catch (error) {
  if (errors.length) console.error('Page errors:', errors);
  await shot('failure').catch(() => {});
  if (popup && !popup.isClosed()) await popup.screenshot({ path: 'test-results/source-completions-failure-popout.png' }).catch(() => {});
  throw error;
} finally {
  await browser?.close();
  await server?.close();
  updates?.close();
  workspace?.close();
  await expect.poll(() => manuscripts.busyForProject('paper'), { timeout: 30000 }).toBe(false);
  await manuscripts.stop();
  await library.idle();
  library.stop();
  store?.close();
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
}
