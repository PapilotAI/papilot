// Direct image and table editing on the live manuscript PDF: LaSuit's
// SyncTeX overlays, gestures and source edits, wired into Papilot's PDF view.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chromium, expect } from './playwright.mjs';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-pdf-object-'));
process.env.PAPILOT_DATA = path.join(temp, 'data');
delete process.env.PAPILOT_DESKTOP;
const [{ App, createServer }, { Store }, { Workspace }, { Manuscripts }, { buildApp, gitQueue }, { Updates }, { AGENT_IDS }] = await Promise.all([
  import('../engine/src/server.ts'), import('../src/server/store.ts'), import('../src/server/workspace.ts'), import('../src/server/manuscript.ts'),
  import('../src/server/app.ts'), import('../src/server/updates.ts'), import('../src/shared.ts'),
]);
class InertAgent extends EventEmitter { ready = false; close() {} }
const root = path.join(temp, 'paper');
const git = (...args) => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); };
write('main.tex', String.raw`\documentclass{article}
\usepackage{graphicx}
\usepackage{booktabs}
\begin{document}
\section{Intro}
Hello world.
\begin{figure}[htbp]
\centering
\includegraphics[width=0.4\linewidth]{figures/plot}
\caption{Demo figure}
\end{figure}
\begin{table}[htbp]
\centering
\caption{Demo table}
\begin{tabular}{lc}
\toprule
A & B \\
\midrule
1 & 2 \\
\bottomrule
\end{tabular}
\end{table}
\end{document}
`);
fs.mkdirSync(path.join(root, 'figures'), { recursive: true });
fs.copyFileSync(path.resolve('src/web/example-paper.jpg'), path.join(root, 'figures', 'plot.png'));
git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost'); git('add', '.'); git('commit', '-qm', 'Paper');

const engine = new App(root), reviewServer = createServer(engine);
await reviewServer.listen({ host: '127.0.0.1', port: 0 });
engine.url = `http://127.0.0.1:${reviewServer.server.address().port}`;
const call = async (route, body) => {
  const response = await fetch(engine.url + route, { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', 'X-Review-Token': engine.csrf }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || response.statusText);
  return result;
};
const review = { url: engine.url, token: engine.csrf, get: route => call(route), post: (route, body = {}) => call(route, body) };
fs.mkdirSync(process.env.PAPILOT_DATA, { recursive: true });
const store = new Store(path.join(process.env.PAPILOT_DATA, 'state.sqlite3')), manuscripts = new Manuscripts();
const workspace = new Workspace(store, new InertAgent(), async () => review, Object.fromEntries(AGENT_IDS.filter(id => id !== 'codex').map(id => [id, new InertAgent()])));
store.saveProject({ id: 'paper', name: 'Object paper', path: root, createdAt: Date.now() });
const listener = { kind: 'local', port: 0, publicOrigin: '', owner: '' };
const updates = new Updates({ root: process.cwd(), data: process.env.PAPILOT_DATA, version: '0.9.2', port: 0, supported: false, busy: () => false, shutdown() {}, latest: async () => '0.9.2' });
const server = await buildApp({ store, workspace, manuscripts, listener, csrf: 'pdf-object-test', serialGit: gitQueue(), dist: path.resolve('dist'), version: '0.9.2', connectReview: async () => review, updates });
await server.listen({ host: '127.0.0.1', port: 0 }); listener.port = server.server.address().port;
const origin = `http://127.0.0.1:${listener.port}`;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 900 } });
page.setDefaultTimeout(20000);
const errors = [];
page.on('pageerror', error => errors.push(error.message));
page.on('response', response => { if (response.status() >= 500) errors.push(`${response.status()} ${response.url()}`); });

const source = () => fs.readFileSync(path.join(root, 'main.tex'), 'utf8');
const lineCount = () => source().split(String.fromCharCode(10)).length;
const buildKey = async () => {
  const state = await manuscripts.state('paper', root);
  assert.equal(state.build.status, 'ready', state.build.error);
  return state.build.key;
};
const waitFor = async predicate => {
  await expect.poll(async () => { try { return Boolean(predicate()); } catch { return false; } }, { timeout: 90000 }).toBe(true);
};
// The server can finish while the previous PDF still has visible handles.
// Wait for the editor to measure objects against the new PDF as well.
const measuredBuilds = new Set();
page.on('requestfinished', request => {
  const url = new URL(request.url());
  if (url.pathname.endsWith('/manuscript/source/place')) measuredBuilds.add(url.searchParams.get('key'));
});
const nextBuild = async before => {
  await expect.poll(async () => {
    const state = await manuscripts.state('paper', root);
    return state.build.status === 'ready' && state.build.key !== before && measuredBuilds.has(state.build.key) ? state.build.key : '';
  }, { timeout: 90000 }).not.toBe('');
  await expect(page.locator('.pdf-object-status')).toHaveCount(0, { timeout: 30000 });
  await expect(page.locator('.pdf-object-box').first()).toBeVisible({ timeout: 30000 });
};
const textBounds = async pageNumber => {
  const data = await page.evaluate(async pageNumber => {
    const state = await fetch('/api/projects/paper/manuscript').then(response => response.json());
    return fetch(`/api/projects/paper/manuscript/words?key=${encodeURIComponent(state.build.key)}&page=${pageNumber}`).then(response => response.json());
  }, pageNumber);
  const words = data.words.filter(word => word[4] > 0);
  const left = Math.min(...words.map(word => word[1])), right = Math.max(...words.map(word => word[1] + word[4]));
  const top = Math.min(...words.map(word => word[2] - word[3] * 0.95)), bottom = Math.max(...words.map(word => word[2] + word[3] * 0.35));
  const layer = await page.locator(`.pdf-object-layer[data-page="${pageNumber}"]`).boundingBox();
  assert.ok(layer);
  return { width: layer.width * (right - left) / data.width, height: layer.height * (bottom - top) / data.height };
};

await page.goto(origin, { waitUntil: 'networkidle' });
await expect.poll(async () => (await manuscripts.state('paper', root)).build.status, { timeout: 90000 }).toBe('ready');
// Compact and expanded controls must operate on the same edit session.
const viewport = page.viewportSize();
const layout = page.getByRole('button', { name: 'Page layout', exact: true });
const direct = page.locator('.pdf-object-toggle');
await page.setViewportSize({ ...viewport, width: 1000 });
await layout.click();
const drag = page.getByRole('menuitemcheckbox', { name: 'Drag to edit', exact: true });
await expect(drag).not.toBeChecked();
await drag.click();
await expect(page.locator('.pdf-object-box').first()).toBeVisible({ timeout: 30000 });
await page.setViewportSize({ ...viewport, width: 2100 });
await expect(direct).toBeVisible();
await expect(direct).toHaveAttribute('aria-pressed', 'true');
await direct.click();
await expect(page.locator('.pdf-object-box')).toHaveCount(0);
await direct.click();
await page.setViewportSize(viewport);
await expect(page.locator('.pdf-object-box').first()).toBeVisible({ timeout: 30000 });
assert.equal(await page.locator('.pdf-object-image').count(), 1);
assert.equal(await page.locator('.pdf-object-table').count(), 1);
assert.equal(await page.locator('.pdf-object-image .pdf-object-handle').count(), 8);
assert.equal(await page.locator('.pdf-object-table .pdf-object-handle').count(), 8);

// Image alignment and floating selection bar.
const image = page.locator('.pdf-object-image').first();
await image.click({ position: { x: 20, y: 20 } });
const imageBar = page.locator('.pdf-object-bar');
await expect(imageBar).toContainText('Center');
let key = await buildKey();
await imageBar.getByRole('button', { name: 'Center', exact: true }).click();
await waitFor(() => source().includes('\\makebox'));
await nextBuild(key);

// Drag to move writes the LaSuit offset wrappers.
key = await buildKey();
const box = await page.locator('.pdf-object-image').first().boundingBox();
await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
await page.mouse.down();
await page.mouse.move(box.x + box.width / 2 + 20, box.y + box.height / 2 + 10, { steps: 6 });
await page.mouse.up();
await waitFor(() => /\\hspace\*.*\\includegraphics/s.test(source()));
await nextBuild(key);

// Drag the east handle to resize the image.
key = await buildKey();
const imageAfterMove = page.locator('.pdf-object-image').first();
await imageAfterMove.click({ position: { x: 20, y: 20 } });
const grip = imageAfterMove.locator('.pdf-object-handle[data-handle="e"]');
const gripBox = await grip.boundingBox();
await page.mouse.move(gripBox.x + gripBox.width / 2, gripBox.y + gripBox.height / 2);
await page.mouse.down();
await page.mouse.move(gripBox.x + gripBox.width / 2 + 30, gripBox.y + gripBox.height / 2, { steps: 5 });
await page.mouse.up();
await waitFor(() => /\\includegraphics\[[^\]]*width=[\d.]+cm/.test(source()));
await nextBuild(key);

// Dragging the image past its column caps it at the text measure.
key = await buildKey();
const imageBeforeLimit = source();
const wideImage = page.locator('.pdf-object-image').first();
const wideImageGrip = await wideImage.locator('.pdf-object-handle[data-handle="e"]').boundingBox();
await page.mouse.move(wideImageGrip.x + wideImageGrip.width / 2, wideImageGrip.y + wideImageGrip.height / 2);
await page.mouse.down();
await page.mouse.move(wideImageGrip.x + wideImageGrip.width / 2 + 800, wideImageGrip.y + wideImageGrip.height / 2, { steps: 10 });
await page.mouse.up();
await waitFor(() => source() !== imageBeforeLimit);
await nextBuild(key);
const wideImageBox = await page.locator('.pdf-object-image').first().boundingBox();
const imagePage = await page.locator('.pdf-object-image').first().evaluate(el => el.closest('.pdf-object-layer').dataset.page);
const imageBounds = await textBounds(Number(imagePage));
assert.ok(wideImageBox.width <= imageBounds.width + 2, `${wideImageBox.width} > ${imageBounds.width}`);
assert.ok(wideImageBox.width >= imageBounds.width - 8, `image did not reach the limit: ${wideImageBox.width} < ${imageBounds.width}`);

// Table cell selection, double-click editing and row insertion.
key = await buildKey();
const cell = page.locator('.pdf-object-cell').first();
await cell.click();
await expect(page.locator('.pdf-object-cell.selected')).toHaveCount(1);
await expect(page.locator('.pdf-object-bar')).toContainText('Row above');
await cell.dblclick();
await page.locator('.pdf-object-cell-input').fill('X');
await page.locator('.pdf-object-cell-input').press('Enter');
await waitFor(() => source().includes('X & B'));
await nextBuild(key);

key = await buildKey();
const cellAgain = page.locator('.pdf-object-cell').first();
await cellAgain.click();
await page.locator('.pdf-object-bar').getByRole('button', { name: 'Row below', exact: true }).click();
await waitFor(() => lineCount() > 24);
await nextBuild(key);

// Shift+Enter inserts a line break inside a PDF table cell.
key = await buildKey();
const breakCell = page.locator('.pdf-object-cell').first();
await breakCell.dblclick();
const cellInput = page.locator('.pdf-object-cell-input');
await cellInput.fill('Top');
await cellInput.press('Shift+Enter');
await cellInput.type('Bottom');
await cellInput.press('Enter');
await waitFor(() => source().includes('\\shortstack{Top \\\\ Bottom}'));
await nextBuild(key);

// Outer table handle resizes spacing without scaling text.
key = await buildKey();
const table = page.locator('.pdf-object-table').first();
const tableGrip = table.locator('.pdf-object-handle[data-handle="e"]');
const tableGripBox = await tableGrip.boundingBox();
await page.mouse.move(tableGripBox.x + tableGripBox.width / 2, tableGripBox.y + tableGripBox.height / 2);
await page.mouse.down();
await page.mouse.move(tableGripBox.x + tableGripBox.width / 2 + 24, tableGripBox.y + tableGripBox.height / 2, { steps: 5 });
await page.mouse.up();
await waitFor(() => source().includes('\\tabcolsep'));
await nextBuild(key);
assert.ok(!source().includes('\\resizebox'));

// Dragging the table past its column caps it at the text measure.
key = await buildKey();
const tableBeforeLimit = source();
const wideTable = page.locator('.pdf-object-table').first();
const wideTableGrip = await wideTable.locator('.pdf-object-handle[data-handle="e"]').boundingBox();
await page.mouse.move(wideTableGrip.x + wideTableGrip.width / 2, wideTableGrip.y + wideTableGrip.height / 2);
await page.mouse.down();
await page.mouse.move(wideTableGrip.x + wideTableGrip.width / 2 + 800, wideTableGrip.y + wideTableGrip.height / 2, { steps: 10 });
await page.mouse.up();
await waitFor(() => source() !== tableBeforeLimit);
await nextBuild(key);
const wideTableBox = await page.locator('.pdf-object-table').first().boundingBox();
const tablePage = await page.locator('.pdf-object-table').first().evaluate(el => el.closest('.pdf-object-layer').dataset.page);
const tableBounds = await textBounds(Number(tablePage));
assert.ok(wideTableBox.width <= tableBounds.width + 2, `${wideTableBox.width} > ${tableBounds.width}`);
await page.screenshot({ path: 'test-results/pdf-object-edit.png' });
assert.deepEqual(errors, []);
console.log('PDF object editing: image align/move/resize and table edit/insert/resize passed.');

await browser.close();
await server.close();
reviewServer.close();
try { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Windows may still hold a handle briefly */ }
