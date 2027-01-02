// The rendered visual LaTeX editor, through the browser, against a real
// Papilot server, Git and LaTeX: edit text and formatting, split paragraphs,
// edit tables and figures, and write the changes back to the .tex source.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chromium, expect } from './playwright.mjs';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-visual-editor-'));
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
const filler = Array.from({ length: 12 }, (_, index) => `\\section{Filler ${index + 1}}\n${'Filler paragraph text for later pages. '.repeat(18)}`).join('\n');
const mainSource = `\\documentclass{article}
\\usepackage{graphicx}
\\usepackage{booktabs}
\\usepackage{multirow}
\\usepackage{xcolor}
\\usepackage{colortbl}
\\usepackage{tikz}
\\begin{document}
\\section{Introduction}
The quick brown fox jumps over the lazy dog. Inline $x^2$ math.

This longer shaded paragraph wraps across several lines when highlighted, with \\textit{italic words}, \\textbf{bold words}, \\underline{underlined words}, \\LaTeX{} and math $a^2+b^2$ kept inside.

\\colorbox[HTML]{ED7D31}{Legacy highlighted text becomes a breakable highlight when saved.}
\\begin{table}
\\centering
\\caption{Demo table}
\\begin{tabular}{ccc}
\\toprule
A & B & C \\\\
\\midrule
1 & 2 & 3 \\\\
4 & 5 & 6 \\\\
\\bottomrule
\\end{tabular}
\\end{table}
\\begin{center}
\\small
\\begin{tabular}{@{}lp{0.62\\linewidth}@{}}
\\toprule
Variable & Purpose \\\\
\\midrule
\\texttt{PAPILOT\\_PORT} & local HTTP port, $7274$ by default \\\\
\\texttt{PAPILOT\\_DATA} & state and generated example by default \\\\
\\texttt{PAPILOT\\_CODEX\\_BIN} & Codex executable \\\\
\\texttt{PAPILOT\\_KIMI\\_BIN} & Kimi Code executable \\\\
\\bottomrule
\\end{tabular}
\\end{center}
\\begin{figure}
\\centering
\\includegraphics[width=0.5\\linewidth]{figures/plot}
\\caption{Demo figure}
\\end{figure}
\\begin{figure}
\\centering
\\includegraphics[height=2cm]{figures/plot}
\\caption{Height figure}
\\end{figure}
\\begin{figure}
\\centering
\\begin{tikzpicture}
\\draw (0,0) rectangle (4,2);
\\draw (0,0) -- (4,2);
\\end{tikzpicture}
\\caption{Vector figure}
\\end{figure}
${filler}
\\end{document}
`;
write('main.tex', mainSource);
fs.mkdirSync(path.join(root, 'figures'), { recursive: true });
fs.copyFileSync(path.resolve('src/web/example-paper.jpg'), path.join(root, 'figures', 'plot.png'));
git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost');
git('add', '.'); git('commit', '-qm', 'Paper');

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
store.saveProject({ id: 'paper', name: 'Visual paper', path: root, createdAt: Date.now() });
const listener = { kind: 'local', port: 0, publicOrigin: '', owner: '' };
const updates = new Updates({ root: process.cwd(), data: process.env.PAPILOT_DATA, version: '0.9.2', port: 0, supported: false, busy: () => false, shutdown() {}, latest: async () => '0.9.2' });
const server = await buildApp({ store, workspace, manuscripts, listener, csrf: 'visual-editor-test', serialGit: gitQueue(), dist: path.resolve(process.env.PAPILOT_TEST_DIST || 'dist'), version: '0.9.2', connectReview: async () => review, updates });
await server.listen({ host: '127.0.0.1', port: 0 }); listener.port = server.server.address().port;
const origin = `http://127.0.0.1:${listener.port}`;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 900 } });
page.setDefaultTimeout(20000);
const errors = [];
page.on('pageerror', error => errors.push(error.message));
page.on('response', response => { if (response.status() >= 500) errors.push(`${response.status()} ${response.url()}`); });
fs.mkdirSync('test-results', { recursive: true });
const shot = name => page.screenshot({ animations: 'disabled', path: `test-results/visual-editor-${name}.png` });
const settle = async () => {
  let result;
  await expect.poll(async () => { result = await manuscripts.state('paper', root); return result.build.status; }, { timeout: 90000 }).not.toBe('building');
  assert.equal(result.build.status, 'ready', result.build.error);
  return result.build;
};
const selectText = (needle, occurrence = 0) => page.evaluate(({ needle, occurrence }) => {
  const root = document.querySelector('.ve-page');
  if (!root) return false;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let seen = 0, node;
  while ((node = walker.nextNode())) {
    const index = node.textContent.indexOf(needle);
    if (index < 0) continue;
    if (seen++ < occurrence) continue;
    const range = document.createRange();
    range.setStart(node, index); range.setEnd(node, index + needle.length);
    const selection = window.getSelection();
    selection.removeAllRanges(); selection.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
    return true;
  }
  return false;
}, { needle, occurrence });

try {
  await settle();
  await page.addInitScript(app => {
    if (location.origin !== app) return;
    localStorage.setItem('papilot:project', 'paper');
    localStorage.setItem('papilot:language', 'en');
  }, origin);
  await page.goto(origin);
  await expect(page.locator('.pdf-view .textLayer span', { hasText: 'quick' }).first()).toBeVisible({ timeout: 60000 });
  // Double-clicking a PDF word highlights its line in the docked source pane;
  // clicking a source line locates that line back on the PDF.
  const sourcePane = page.locator('.tex-source-pane');
  await expect(sourcePane).toContainText('The quick brown fox', { timeout: 30000 });
  await page.locator('.pdf-view .textLayer span', { hasText: 'quick' }).first().dblclick();
  await expect(sourcePane.locator('.cm-source-focus').first()).toContainText('quick', { timeout: 15000 });
  await expect(sourcePane.locator('.cm-source-word')).toHaveText('quick');
  await page.locator('.pdf-view .textLayer span', { hasText: /^the\s*$/ }).first().dblclick();
  await expect(sourcePane.locator('.cm-source-word')).toHaveText('the');
  const sideTabs = page.getByRole('tablist', { name: 'Side panels', exact: true });
  await expect(sideTabs.getByRole('tab', { name: 'New task', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(sideTabs.getByRole('tab', { name: /main\.tex/ })).toHaveCount(0);
  await sourcePane.locator('.cm-line', { hasText: 'quick' }).first().click();
  await expect(page.locator('.pdf-view .problem-flash')).toBeVisible({ timeout: 10000 });
  // The docked TeX column itself edits the file and saves it directly.
  const sourceEditor = sourcePane.locator('.cm-content');
  await expect(sourceEditor).toBeVisible({ timeout: 30000 });
  await sourceEditor.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.insertText('\n% docked source edit');
  await expect(sourcePane.locator('.tex-source-pane-dirty')).toBeVisible();
  await sourcePane.locator('.tex-source-pane-save').click();
  await expect.poll(() => fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toContain('% docked source edit');
  await expect(settle()).resolves.toMatchObject({ status: 'ready' });
  const readerSheet = page.locator('.pdf-view .page').first();
  await expect(readerSheet).toBeVisible();
  const readerBounds = await readerSheet.boundingBox();
  await page.getByRole('button', { name: 'Visual editor', exact: true }).click();
  const editor = page.locator('.visual-editor');
  await expect(editor).toBeVisible();
  // Formatting tools overlay the top of the page without shortening the canvas.
  await expect.poll(() => editor.evaluate(el => {
    const header = el.querySelector('.ve-toolbar-top').getBoundingClientRect();
    const tools = el.querySelector('.ve-toolbar-bottom').getBoundingClientRect();
    const canvas = el.querySelector('.ve-canvas').getBoundingClientRect();
    return tools.height > 0 && Math.abs(tools.top - header.bottom) <= 1 &&
      Math.abs(tools.top - canvas.top) <= 1 && Math.abs(canvas.bottom - el.getBoundingClientRect().bottom) <= 1;
  })).toBe(true);
  await expect.poll(async () => {
    const sheet = await editor.locator('.ve-pdf-page').first().boundingBox();
    return sheet ? Math.max(...['x', 'y', 'width', 'height'].map(key => Math.abs(sheet[key] - readerBounds[key]))) : Infinity;
  }).toBeLessThanOrEqual(1);
  const paragraph = page.locator('.ve-page .ve-paragraph', { hasText: 'quick brown fox' });
  await expect(paragraph).toContainText('quick brown fox');
  // Clicking a word in the docked TeX source locates that word in the visual
  // editor without leaving edit mode.
  const sourceQuick = await sourcePane.locator('.cm-line', { hasText: 'quick' }).first().evaluate(el => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const index = (node.textContent || '').indexOf('quick');
      if (index < 0) continue;
      const range = document.createRange();
      range.setStart(node, index); range.setEnd(node, index + 5);
      const rect = range.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }
    return null;
  });
  assert.ok(sourceQuick);
  await page.mouse.click(sourceQuick.x, sourceQuick.y);
  await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe('quick');
  await expect(editor).toBeVisible();
  await expect(page.locator('.ve-locate')).toHaveCount(1);
  await page.evaluate(() => getSelection()?.removeAllRanges());
  await expect(page.locator('.ve-locate-word')).toHaveCount(0, { timeout: 5000 });
  await expect(page.locator('.ve-locate')).toHaveCount(0, { timeout: 5000 });
  // The visual editor shows the compiled PDF pages themselves, with editable
  // blocks placed exactly over their printed SyncTeX rectangles.
  await expect(page.locator('.ve-page')).toHaveAttribute('data-layout', 'pdf');
  const pdfPageCount = await page.locator('.ve-page > .ve-pdf-page').count();
  const stateNow = await manuscripts.state('paper', root);
  assert.ok(pdfPageCount > 0);
  assert.equal(pdfPageCount, stateNow.build.pages?.length, JSON.stringify({ pdfPageCount, pages: stateNow.build.pages?.length }));
  assert.ok(await page.locator('.ve-page > .ve-block[data-placed="true"]').count() > 0);
  // Page rects match the compiled PDF page sizes.
  const pageRects = await page.locator('.ve-page > .ve-pdf-page').evaluateAll(pages => pages.map(page => [page.offsetWidth, page.offsetHeight]));
  stateNow.build.pages.forEach(([w, h], index) => {
    const rect = pageRects[index];
    assert.ok(rect && Math.abs(rect[0] / rect[1] - w / h) < 0.01, JSON.stringify({ rect, expected: [w, h] }));
  });
  const sourceColumn = await page.locator('.panel-source-column').boundingBox();
  const middleColumn = await page.locator('.panel-middle').boundingBox();
  assert.ok(sourceColumn && middleColumn && sourceColumn.x + sourceColumn.width <= middleColumn.x + 1, JSON.stringify({ sourceColumn, middleColumn }));
  const hideTasks = await page.getByRole('button', { name: 'Hide task list', exact: true }).boundingBox();
  const sourceToggle = await editor.locator('.source-panel-toggle').boundingBox();
  const pdfMode = await editor.locator('.pdf-modes').getByRole('button', { name: 'PDF', exact: true }).boundingBox();
  assert.ok(hideTasks && sourceToggle && pdfMode && hideTasks.x < sourceToggle.x && sourceToggle.x + sourceToggle.width <= pdfMode.x + 1, JSON.stringify({ hideTasks, sourceToggle, pdfMode }));
  await expect(page.locator('.ve-page .ve-table').first()).toBeVisible();
  const centerTable = page.locator('.ve-table-block[data-outer="center"]', { hasText: 'PAPILOT_PORT' });
  await expect(centerTable).toBeVisible();
  await expect(centerTable.locator('.ve-raw')).toHaveCount(0);
  await expect(centerTable.locator('.ve-table-caption')).toHaveCount(0);
  assert.equal(await centerTable.locator('table').count(), 1);
  // Natural-width tables are not stretched to the page width like the PDF.
  const naturalWidth = await page.evaluate(() => {
    const pageEl = document.querySelector('.ve-page');
    const table = Array.from(document.querySelectorAll('.ve-table-block')).find(el => el.textContent?.includes('Demo table'))?.querySelector('table');
    if (!pageEl || !table) return null;
    const style = getComputedStyle(pageEl);
    const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
    const left = pageEl.getBoundingClientRect().left + parseFloat(style.paddingLeft);
    const contentWidth = pageEl.clientWidth - padding;
    const rect = table.getBoundingClientRect();
    return { width: rect.width, contentWidth, left: rect.left, contentLeft: left };
  });
  assert.ok(naturalWidth && naturalWidth.width < naturalWidth.contentWidth - 40, JSON.stringify(naturalWidth));
  assert.ok(naturalWidth.left > naturalWidth.contentLeft + 4, JSON.stringify(naturalWidth));
  await expect(page.locator('.ve-page .ve-figure-img').first()).toBeVisible();
  // Height-only figures keep their image aspect ratio in the flow page.
  await expect.poll(async () => page.locator('.ve-page .ve-figure-img').first().evaluate(img => img.complete ? img.naturalWidth : 0)).toBeGreaterThan(0);
  const heightOnly = page.locator('.ve-page .ve-figure[data-kind="figure"]', { hasText: 'Height figure' });
  const heightOnlyImg = await heightOnly.locator('.ve-figure-img').boundingBox();
  const heightOnlyRatio = await heightOnly.locator('.ve-figure-img').evaluate(img => img.naturalWidth / img.naturalHeight);
  assert.ok(heightOnlyImg && heightOnlyImg.width > 20 && Math.abs(heightOnlyImg.width / heightOnlyImg.height - heightOnlyRatio) < 0.05, JSON.stringify({ heightOnlyImg, heightOnlyRatio }));
  // LaTeX-drawn figures (no \includegraphics) preview their compiled PDF region.
  const preview = page.locator('.ve-page .ve-figure-preview').first();
  await expect(preview).toContainText('Vector figure');
  await expect(preview.locator('.ve-figure-preview-img')).toBeVisible({ timeout: 60000 });
  await expect.poll(() => preview.locator('.ve-figure-preview-img').evaluate(img => img.complete ? img.naturalWidth : 0)).toBeGreaterThan(0);
  await expect.poll(() => preview.locator('.ve-figure-preview-img').evaluate(img => img.getBoundingClientRect().height)).toBeGreaterThan(20);
  // The PDF, Changes and Visual editor buttons share one toolbar row.
  const modeTops = await editor.locator('.pdf-modes > button').evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().top));
  await expect(editor.getByRole('group', { name: 'Show', exact: true }).getByRole('button')).toHaveCount(3);
  await expect(editor.getByRole('group', { name: 'Page layout', exact: true }).getByRole('button')).toHaveCount(3);
  assert.equal(modeTops.length, 6);
  assert.ok(Math.max(...modeTops) - Math.min(...modeTops) < 2, `mode buttons wrapped: ${modeTops}`);
  // Narrowing the docked source column wraps long TeX lines to its width.
  const sourceResizer = page.locator('.panel-resizer[data-side="source"]');
  await expect(sourceResizer).toBeVisible();
  const resizerBox = await sourceResizer.boundingBox();
  assert.ok(resizerBox);
  const paneWidthBefore = await sourcePane.evaluate(el => el.getBoundingClientRect().width);
  await page.mouse.move(resizerBox.x + resizerBox.width / 2, resizerBox.y + resizerBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(resizerBox.x + resizerBox.width / 2 - 100, resizerBox.y + resizerBox.height / 2, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => sourcePane.evaluate(el => el.getBoundingClientRect().width)).toBeLessThan(paneWidthBefore);
  await expect.poll(async () => sourcePane.locator('.cm-scroller').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(2);
  const wrappedHeight = await sourcePane.locator('.cm-line', { hasText: 'quick brown fox' }).first().evaluate(el => el.getBoundingClientRect().height);
  assert.ok(wrappedHeight > 30, `source line did not wrap: ${wrappedHeight}px`);
  await sourcePane.locator('.cm-scroller').evaluate(el => { el.scrollTop = 0; });
  await shot('open');

  const sheet = page.locator('.ve-page');
  const canvas = editor.locator('.ve-canvas');
  // The PDF alone can be correct while an opaque editing layer, a second
  // image or a reflowed HTML table obscures it. In addition to comparing
  // all PDF pixels below, verify the editing layer itself adds zero ink.
  // A solid contrasting backing exposes even an empty white overlay and
  // avoids SVG antialias rounding when Chromium repaints an image.
  const compareViewport = async name => {
    const tools = `
      .ve-selection, .ve-object-tools, .ve-object-tools * { visibility: hidden !important }
      .ve-table-frame, .ve-figure-frame, .ve-page td { outline: none !important }
      .ve-page td.ve-cell-selected { box-shadow: none !important }
      .ve-page ::selection { background: transparent !important }
    `;
    // The fixed toolbar can overlay the canvas. Finish its color transitions
    // before the first capture so both images include the same button borders.
    await editor.locator('.ve-toolbar').first().evaluate(el => Promise.all(
      el.getAnimations({ subtree: true }).filter(a => a instanceof CSSTransition).map(a => a.finished.catch(() => {}))));
    const controls = await page.addStyleTag({ content: tools });
    // Mask the overlapping editor chrome so only the page area is compared.
    const chrome = [editor.locator('.ve-toolbar-top').first(), editor.locator('.ve-command-rows').first()];
    const capture = style => canvas.screenshot({ animations: 'disabled', caret: 'hide', style, mask: chrome, maskColor: '#86a7c3' });
    const backing = `.ve-pdf-page-img { visibility: hidden !important }
      .ve-pdf-page { background: #86a7c3 !important }`;
    const edited = await capture(backing);
    const pdf = await capture(backing + '.ve-page > .ve-block { visibility: hidden !important }');
    await controls.evaluate(el => el.remove());
    if (!edited.equals(pdf)) {
      fs.writeFileSync(`test-results/visual-editor-${name}-view.png`, edited);
      fs.writeFileSync(`test-results/visual-editor-${name}-pdf.png`, pdf);
    }
    assert.ok(edited.equals(pdf), `The editing layer changed printed pixels at ${name}`);
    console.log(`${name}: editing layer added no ink in the visible area`);
  };
  // Decode each displayed SVG independently at its intrinsic size. Reusing
  // the viewport's async image can capture partially decoded embedded photos
  // while scrolling. Read every pixel on the CPU, including offscreen pages.
  const raster = () => sheet.locator('.ve-pdf-page-img').evaluateAll(async images => {
    const hashes = [];
    for (const pageImage of images) {
      pageImage.loading = 'eager';
      await pageImage.decode();
      const src = new URL(pageImage.currentSrc);
      if (src.searchParams.get('key') !== pageImage.closest('.ve-page').dataset.build ||
          Number(src.searchParams.get('page')) !== hashes.length) throw Error('Stale page in editor');
      const response = await fetch(src);
      if (!response.ok) throw Error('Unable to read compiled page');
      const image = new Image();
      image.decoding = 'sync';
      image.src = URL.createObjectURL(await response.blob());
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      context.drawImage(image, 0, 0);
      URL.revokeObjectURL(image.src);
      const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
      hashes.push([canvas.width, canvas.height, ...new Uint8Array(await crypto.subtle.digest('SHA-256', data))]);
    }
    return hashes;
  });
  const draft = async () => {
    await expect(editor).toHaveAttribute('data-preview', /ready|failed/, { timeout: 90000 });
    assert.equal(await editor.getAttribute('data-preview'), 'ready', await editor.locator('.ve-status').innerText());
    await expect(sheet.locator('.ve-modified')).toHaveCount(0);
    await expect(sheet.locator('.ve-cell-pending')).toHaveCount(0);
    await expect(sheet.locator('.ve-format-preview, .ve-live-ink')).toHaveCount(0);
    const key = await sheet.getAttribute('data-build');
    assert.ok(key);
    return { key, pixels: await raster() };
  };
  const matchesSaved = async ({ key, pixels }) => {
    // File writes can be observed before the POST completes. Wait until the
    // editor acknowledges the save before looking up the published build.
    await expect(editor).toHaveAttribute('data-preview', 'idle', { timeout: 60000 });
    const build = await settle();
    await expect(editor.locator('.ve-status')).toHaveText('Saved', { timeout: 60000 });
    await expect(sheet).toHaveAttribute('data-build', build.key, { timeout: 60000 });
    assert.equal(build.pages.length, await sheet.locator('.ve-pdf-page').count());
    assert.deepEqual(await raster(), pixels, 'Different rendered pixels in ' + key + ' and ' + build.key);
    console.log(`Draft and saved PDF matched on ${pixels.length} pages (${pixels.reduce((n, [w, h]) => n + w * h, 0)} pixels).`);
  };
  const originalSource = fs.readFileSync(path.join(root, 'main.tex'), 'utf8');
  await paragraph.scrollIntoViewIfNeeded();
  const ink = () => paragraph.screenshot({ caret: 'hide', style: '.ve-caret { visibility: hidden }' });
  const resting = await ink();
  await paragraph.click();
  assert.ok(resting.equals(await ink()), 'Focusing changed the printed paragraph');
  const pageIndex = Number(await paragraph.getAttribute('data-page'));
  const words = await manuscripts.words('paper', await sheet.getAttribute('data-build'), pageIndex);
  const quick = words.words.find(([text]) => text === 'quick');
  assert.ok(quick);
  const printed = await sheet.locator('.ve-pdf-page').nth(pageIndex).boundingBox();
  // Drag on the printed words. TeX's indent and font metrics differ from
  // those of the invisible editable paragraph underneath.
  const brown = words.words.find(([text]) => text === 'brown');
  assert.ok(brown);
  const textY = printed.y + (quick[2] - quick[3] / 3) * printed.height / words.height;
  await page.mouse.move(printed.x + quick[1] * printed.width / words.width, textY);
  await page.mouse.down();
  await page.mouse.move(printed.x + (brown[1] + brown[4]) * printed.width / words.width, textY, { steps: 8 });
  await page.mouse.up();
  assert.equal(await page.evaluate(() => getSelection().toString()), 'quick brown');
  // The drag anchor is a text position even if the paper scrolls under it.
  const oldTop = await canvas.evaluate(el => el.scrollTop);
  await page.mouse.move(printed.x + quick[1] * printed.width / words.width, textY);
  await page.mouse.down();
  await canvas.evaluate(el => { el.scrollTop += 42; });
  const scrolled = await sheet.locator('.ve-pdf-page').nth(pageIndex).boundingBox();
  assert.ok(scrolled.y < printed.y);
  await page.mouse.move(scrolled.x + (brown[1] + brown[4]) * scrolled.width / words.width,
    textY + scrolled.y - printed.y, { steps: 6 });
  await page.mouse.up();
  assert.equal(await page.evaluate(() => getSelection().toString()), 'quick brown');
  await canvas.evaluate((el, top) => { el.scrollTop = top; }, oldTop);
  await page.mouse.dblclick(printed.x + (quick[1] + quick[4] / 2) * printed.width / words.width,
    printed.y + (quick[2] - quick[3] / 3) * printed.height / words.height);
  await expect.poll(() => page.evaluate(() => getSelection().toString())).toBe('quick');
  await expect(sheet.locator('.ve-highlight')).toHaveCount(1);
  await page.keyboard.press('Control+b');
  await expect(paragraph.locator('strong')).toHaveText('quick');
  await page.keyboard.press('Control+b');
  await expect(paragraph.locator('strong,b')).toHaveCount(0);
  const beforeEnter = await sheet.locator('.ve-paragraph').count();
  await sheet.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  await sheet.dispatchEvent('keydown', { key: 'Enter', keyCode: 229 });
  assert.equal(await sheet.locator('.ve-paragraph').count(), beforeEnter);
  assert.equal(await paragraph.evaluate(el => getComputedStyle(el).color), 'rgb(17, 17, 17)');
  await shot('focus');
  // Text formatting and typing.
  await expect(page.locator('.tex-source-pane')).toContainText('The quick brown fox', { timeout: 30000 });
  assert.equal(await selectText('quick'), true);
  await expect(page.locator('.tex-source-pane .cm-source-focus').first()).toContainText('quick', { timeout: 15000 });
  await page.getByRole('button', { name: 'Bold', exact: true }).first().click();
  await expect(paragraph.locator('strong')).toHaveText('quick');
  // Format painter copies the bold from quick to brown.
  await page.getByRole('button', { name: 'Format painter', exact: true }).click();
  assert.equal(await selectText('brown'), true);
  await page.locator('.ve-page').dispatchEvent('mouseup');
  await expect(paragraph.locator('strong', { hasText: 'brown' })).toHaveCount(1);
  // Shading a multi-line paragraph stays breakable in the compiled PDF.
  const shadedParagraph = page.locator('.ve-page .ve-paragraph', { hasText: 'This longer shaded paragraph' });
  assert.equal(await page.evaluate(() => {
    const root = document.querySelector('.ve-page');
    if (!root) return false;
    const target = Array.from(root.querySelectorAll('.ve-paragraph')).find(el => el.textContent?.startsWith('This longer shaded paragraph'));
    if (!target) return false;
    const range = document.createRange();
    range.selectNodeContents(target);
    const selection = window.getSelection();
    selection.removeAllRanges(); selection.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
    return true;
  }), true);
  await page.getByRole('button', { name: 'Shading', exact: true }).click();
  const shadingDialog = page.getByRole('dialog', { name: 'Text shading', exact: true });
  await expect(shadingDialog).toBeVisible();
  await shadingDialog.getByRole('group', { name: 'Standard colors', exact: true }).getByRole('button', { name: '#FFFF00', exact: true }).click();
  await expect(shadedParagraph.locator('[data-bg="#FFFF00"]')).toHaveCount(1);
  await expect(page.locator('.ve-page .ve-paragraph', { hasText: 'Legacy highlighted text' }).locator('[data-bg="#ED7D31"]')).toHaveCount(1);
  // Shading a section title compiles with hyperref bookmarks too.
  assert.equal(await selectText('Introduction'), true);
  await page.getByRole('button', { name: 'Shading', exact: true }).click();
  await page.getByRole('dialog', { name: 'Text shading', exact: true }).getByRole('group', { name: 'Standard colors', exact: true }).getByRole('button', { name: '#FFFF00', exact: true }).click();
  await expect(page.locator('.ve-heading').first().locator('[data-bg="#FFFF00"]')).toHaveCount(1);
  // Word-style colour palette and underline.
  assert.equal(await selectText('lazy'), true);
  await page.getByRole('button', { name: 'Text color', exact: true }).click();
  const colorDialog = page.getByRole('dialog', { name: 'Text color', exact: true });
  await expect(colorDialog).toBeVisible();
  await colorDialog.getByRole('button', { name: '#7030A0', exact: true }).click();
  await expect(paragraph.locator('[data-color="#7030A0"]')).toHaveText('lazy');
  assert.equal(await selectText('jumps'), true);
  await page.getByRole('button', { name: 'Underline', exact: true }).click();
  await expect(paragraph.locator('u')).toHaveText('jumps');
  await paragraph.click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(' Added text.');
  await expect(paragraph).toContainText('Added text.');
  await expect(paragraph).toHaveAttribute('data-typing', /Added text/);
  assert.equal(await paragraph.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(255, 255, 255)');
  // Shift+Enter inserts a soft line break inside the paragraph; long text
  // wraps at the column edge instead of running past the page.
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type(' Soft line.');
  await expect(paragraph.locator('br')).toHaveCount(1);
  await expect(paragraph).toContainText('Soft line.');
  await expect(sourceEditor).toContainText('Soft line.');
  await page.keyboard.type(' AVeryLongUnbrokenWordThatMustWrapInsideTheParagraphColumnWithoutOverflowingThePageOrTheNextColumn');
  await expect.poll(() => paragraph.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await expect(paragraph.locator('br')).toHaveCount(1);
  await shot('typing');
  // Split the paragraph at the end.
  await page.keyboard.press('Enter');
  await page.keyboard.insertText('Second paragraph.');
  const secondParagraph = page.locator('.ve-page .ve-paragraph', { hasText: 'Second paragraph.' });
  await expect(secondParagraph).toBeVisible();
  // Pasted line breaks stay in the paragraph instead of flattening text.
  await page.evaluate(() => {
    const target = Array.from(document.querySelectorAll('.ve-page .ve-paragraph')).find(el => el.textContent?.includes('Second paragraph.'));
    if (!target) throw new Error('paragraph not found');
    const range = document.createRange();
    range.selectNodeContents(target);
    range.collapse(false);
    const selection = window.getSelection();
    selection?.removeAllRanges(); selection?.addRange(range);
    const data = new DataTransfer();
    data.setData('text/plain', ' Pasted line one\nPasted line two');
    target.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect(secondParagraph).toContainText('Pasted line two');
  assert.ok(await secondParagraph.locator('br').count() > 0);

  const textDraft = await draft();
  assert.notEqual(textDraft.key, stateNow.build.key);
  assert.equal(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), originalSource);
  assert.equal(manuscripts.currentKey('paper'), stateNow.build.key);
  await shot('text-format');
  await compareViewport('text');
  page.once('dialog', dialog => dialog.dismiss());
  await editor.locator('.pdf-modes').getByRole('button', { name: 'PDF', exact: true }).click();
  await expect(secondParagraph).toContainText('Pasted line two');
  await editor.locator('.ve-toolbar-top').getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toContain('\\textbf{quick}');
  const savedText = fs.readFileSync(path.join(root, 'main.tex'), 'utf8');
  assert.ok(savedText.includes('\\textbf{quick}'), savedText);
  assert.ok(savedText.includes('\\textbf{brown}'), savedText);
  assert.ok(savedText.includes('\\textcolor[HTML]{7030A0}{lazy}'), savedText);
  assert.ok(savedText.includes('\\underline{jumps}'), savedText);
  assert.ok(savedText.includes('Added text.'));
  const softBreak = savedText.match(/Added text[^\n]{0,120}Soft line\./s);
  assert.ok(softBreak && softBreak[0].includes('\\\\'), JSON.stringify(softBreak?.[0]));
  assert.ok(fs.readFileSync(path.join(root, 'main.tex'), 'utf8').includes('Second paragraph.'));
  assert.ok(savedText.includes('Pasted line one\\\\ Pasted line two'), savedText);
  assert.ok(savedText.includes('\\usepackage{soul}'), savedText);
  assert.ok(savedText.includes('\\definecolor{papilotbgFFFF00}{HTML}{FFFF00}'), savedText);
  assert.ok(savedText.includes('\\sethlcolor{papilotbgFFFF00}\\hl{'), savedText);
  assert.ok(savedText.includes('\\soulregister{\\underline}{1}'), savedText);
  assert.ok(savedText.includes('\\pdfstringdefDisableCommands'), savedText);
  assert.ok(savedText.includes('\\colorbox[HTML]{FFFF00}{Introduction}'), savedText);
  assert.ok(savedText.includes('\\hl{Legacy highlighted text'), savedText);
  assert.ok(!savedText.includes('\\hl{Introduction}'), savedText);
  assert.ok(!savedText.includes('\\colorbox[HTML]{ED7D31}'), savedText);
  await matchesSaved(textDraft);
  await expect(page.locator('.ve-page .ve-paragraph', { hasText: 'This longer shaded paragraph' }).locator('[data-bg="#FFFF00"]')).toHaveCount(1, { timeout: 30000 });
  await expect.poll(async () => page.locator('.ve-page > .ve-block.ve-modified').count(), { timeout: 30000 }).toBe(0);

  // Table editing: Word-like Tab navigation adds a row after the last cell,
  // then add a column, make a three-line table and style a cell.
  await expect(page.locator('.ve-page .ve-table').first()).toBeVisible();
  const demoTable = page.locator('.ve-page .ve-table').first();
  const demoRows = demoTable.locator('tbody tr');
  const rowsBeforeTab = await demoRows.count();
  const cell = demoRows.nth(1).locator('td').nth(1);
  const tableBar = editor.getByRole('toolbar', { name: 'Table tools', exact: true });
  const cellInput = editor.getByRole('textbox', { name: 'Edit cell', exact: true });
  await cell.evaluate(el => el.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(300);
  await cell.dblclick();
  await shot('cell-editor');
  await expect(cellInput).toHaveValue('2');
  const editorBox = await cellInput.boundingBox(), selectedBox = await cell.boundingBox();
  for (const key of ['x', 'y', 'width', 'height']) assert.ok(Math.abs(editorBox[key] - selectedBox[key]) < 1, JSON.stringify({ editorBox, selectedBox }));
  await cellInput.fill('cancel');
  await cellInput.press('Escape');
  await expect(cell).toHaveText('2');
  await page.keyboard.press('F2');
  await cellInput.fill('\\textbf{42}');
  await cellInput.press('Enter');
  await expect(cell.locator('strong,b')).toHaveText('42');
  await expect(tableBar).toBeVisible();
  await tableBar.getByRole('button', { name: 'Edit cell', exact: true }).click();
  await cellInput.fill('95% correct');
  await cellInput.press('Enter');
  await expect(cell).toHaveText('95% correct');
  await page.keyboard.press('Enter');
  await cellInput.fill('2');
  await cellInput.press('Enter');
  await cell.click();
  await page.keyboard.press('Tab');
  assert.equal(await demoTable.locator('td', { hasText: '3' }).first().evaluate(el => el.contains(document.getSelection()?.anchorNode)), true);
  assert.equal(await page.evaluate(() => getSelection().toString()), '3');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await cell.evaluate(el => el.contains(document.getSelection()?.anchorNode)), true);
  assert.equal(await page.evaluate(() => getSelection().toString()), '2');
  await page.keyboard.insertText('22');
  await expect(cell).toHaveText('22');
  await expect(cell).toHaveClass(/ve-cell-pending/);
  await expect(demoTable.locator('td', { hasText: '3' }).first()).toHaveCSS('color', 'rgba(0, 0, 0, 0)');
  await shot('cell-input');
  await demoRows.last().locator('td').last().click({ position: { x: 6, y: 6 } });
  await page.keyboard.press('Tab');
  await expect.poll(() => demoRows.count()).toBe(rowsBeforeTab + 1);
  await page.keyboard.type('Tabbed row');
  await expect(cellInput).toHaveValue('Tabbed row');
  await cellInput.press('Enter');
  assert.equal(await demoRows.last().locator('td').first().evaluate(el => el.textContent?.includes('Tabbed row') ?? false), true);
  await cell.click();
  const tableTools = editor.getByRole('group', { name: 'Table tools', exact: true });
  const checkIconButtons = async (container, names) => {
    for (const name of names) {
      const tool = container.getByRole('button', { name, exact: true });
      await expect(tool).toHaveAttribute('aria-label', name);
      await expect(tool).toHaveAttribute('title', name);
      await expect(tool.locator('svg[aria-hidden="true"]')).toBeVisible();
    }
  };
  await checkIconButtons(tableTools, ['Column width', 'Average columns', 'Borders', 'Merge cells', 'Split cell', 'Delete row', 'Delete column']);
  await checkIconButtons(tableBar, ['Edit cell', 'Row above', 'Row below', 'Column left', 'Column right']);
  await tableBar.getByRole('button', { name: 'Row below', exact: true }).press('ArrowRight');
  await expect(tableBar.getByRole('button', { name: 'Column left', exact: true })).toBeFocused();
  await expect(tableTools).toBeVisible();
  await tableBar.getByRole('button', { name: 'Column right', exact: true }).click();
  await tableTools.getByRole('button', { name: /^Shading/ }).click();
  await expect(editor.getByRole('button', { name: 'Select row', exact: true })).toHaveCount(1);
  const shadingPanel = editor.getByRole('group', { name: 'Cell shading', exact: true });
  await expect(shadingPanel).toBeVisible();
  await shadingPanel.getByRole('button', { name: '#ED7D31', exact: true }).click();
  await tableTools.getByRole('button', { name: /^Borders/ }).click();
  await expect(editor.getByRole('button', { name: 'Select row', exact: true })).toHaveCount(1);
  const borderPanel = editor.getByRole('group', { name: 'Borders', exact: true });
  await expect(borderPanel).toBeVisible();
  await checkIconButtons(borderPanel, ['Select row', 'Select column', 'Select table', 'All borders', 'No borders',
    'Outer borders', 'Inner borders', 'Top', 'Bottom', 'Left', 'Right', 'Inner H', 'Inner V']);
  await borderPanel.getByRole('button', { name: 'Three-line table', exact: true }).click();
  await borderPanel.getByRole('button', { name: 'All borders', exact: true }).click();
  await borderPanel.getByRole('button', { name: 'Three-line table', exact: true }).click();
  await tableTools.getByRole('button', { name: 'Insert formula', exact: true }).click();
  const prompt = page.getByRole('dialog');
  await prompt.locator('textarea').fill('a^2+b^2');
  await prompt.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(editor.locator('.ve-grid-tools .ve-object-handle')).toHaveCount(8);
  await expect(tableTools.getByRole('button', { name: /^Table size/ })).toHaveCount(0);
  await draft();

  // Center-wrapped tables still support drag selection and Shift-click.
  await centerTable.scrollIntoViewIfNeeded();
  const centerRows = centerTable.locator('tbody tr');
  const dragBox = async locator => { await locator.scrollIntoViewIfNeeded(); const box = await locator.boundingBox(); assert.ok(box); return box; };
  const firstData = centerRows.nth(1).locator('td').first();
  const lastData = centerRows.last().locator('td').last();
  const firstBox = await dragBox(firstData), lastBox = await dragBox(lastData);
  await page.mouse.move(firstBox.x + firstBox.width / 2, firstBox.y + firstBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(lastBox.x + lastBox.width / 2, lastBox.y + lastBox.height / 2, { steps: 8 });
  await page.mouse.up();
  const rowCount = await centerRows.count();
  assert.equal(await centerTable.locator('td.ve-cell-selected').count(), (rowCount - 1) * 2);
  await tableTools.getByRole('button', { name: 'Bold', exact: true }).click();
  assert.equal(await centerTable.locator('td.ve-cell-selected[data-bold="true"]').count(), (rowCount - 1) * 2);
  await centerRows.first().locator('td').first().click();
  await centerRows.last().locator('td').last().click({ modifiers: ['Shift'] });
  assert.equal(await centerTable.locator('td.ve-cell-selected').count(), await centerTable.locator('td').count());
  await centerRows.nth(1).locator('td').first().click();
  // Measure the printed horizontal rule independently of the DOM grid.
  const printedRule = async block => block.locator('table').evaluate(async table => {
    const rect = table.getBoundingClientRect();
    const img = [...table.closest('.ve-page').querySelectorAll('.ve-pdf-page-img')].find(el => {
      const page = el.getBoundingClientRect();
      return rect.top >= page.top && rect.top < page.bottom;
    });
    await img.decode();
    const page = img.getBoundingClientRect(), scale = 3 * img.naturalWidth / page.width;
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth * 3;
    canvas.height = Math.ceil(rect.height * scale) + 60;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 30 - (rect.top - page.top) * scale, canvas.width, img.naturalHeight * 3);
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let best = [0, 0];
    for (let y = 0; y < canvas.height; y++) {
      let start = 0;
      for (let x = 0; x < canvas.width; x++) {
        const at = (y * canvas.width + x) * 4;
        if (data[at + 3] < 100 || data[at] > 140) start = x + 1;
        else if (x - start > best[1] - best[0]) best = [start, x];
      }
    }
    if (best[1] - best[0] < rect.width * scale * 0.9) throw Error('Missing printed table rule');
    return best;
  });
  const beforeColumns = await draft();
  const beforeRule = await printedRule(centerTable);
  const checkRule = async () => {
    const after = await printedRule(centerTable);
    assert.ok(after.every((x, i) => Math.abs(x - beforeRule[i]) <= 1), JSON.stringify({ beforeRule, after }));
    console.log('Printed table edges at 3x resolution', beforeRule, after);
  };
  await expect(centerTable.locator('table')).toHaveAttribute('data-measured', 'true');
  const tableBefore = await centerTable.locator('table').boundingBox();
  const colCell = centerRows.nth(1).locator('td').first();
  const colBox = await dragBox(colCell);
  await page.mouse.move(colBox.x + 1, colBox.y + colBox.height / 2);
  // The selected first column's outer border resizes the edge column.
  await expect(colCell).toHaveCSS('cursor', 'col-resize');
  await page.mouse.move(colBox.x + colBox.width / 2, colBox.y + colBox.height / 2);
  await page.mouse.move(colBox.x + colBox.width / 2, colBox.y + colBox.height - 2, { steps: 4 });
  await expect(colCell).toHaveCSS('cursor', 'row-resize');
  await page.mouse.move(colBox.x + colBox.width - 2, colBox.y + colBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(colBox.x + colBox.width - 2 + 45, colBox.y + colBox.height / 2, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => (await colCell.boundingBox())?.width ?? 0).toBeGreaterThan(colBox.width + 10);
  const colBoxAfter = await colCell.boundingBox();
  assert.ok(colBoxAfter && Math.abs(colBoxAfter.x + colBoxAfter.width - (colBox.x + colBox.width + 45)) < 14, JSON.stringify({ colBox, colBoxAfter }));
  await expect(sourcePane).toContainText(/\\dimexpr [\d.]+bp-1\\tabcolsep/, { timeout: 10000 });
  await draft();
  await checkRule();
  const moved = await colCell.boundingBox(), tableAfter = await centerTable.locator('table').boundingBox();
  assert.ok(Math.abs(tableBefore.width - tableAfter.width) < 0.1 && Math.abs(tableBefore.x - tableAfter.x) < 0.1);
  assert.ok(Math.abs(moved.width - colBox.width - 45) < 1);
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  assert.deepEqual((await draft()).pixels, beforeColumns.pixels);
  await editor.getByRole('button', { name: 'Redo', exact: true }).click();
  await draft();
  await checkRule();
  const current = await dragBox(colCell);
  await page.mouse.move(current.x + current.width - 1, current.y + current.height / 2);
  await page.mouse.down();
  await page.mouse.move(current.x + current.width - 20, current.y + current.height / 2);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  assert.ok(Math.abs((await colCell.boundingBox()).width - current.width) < 0.1);
  await centerRows.first().locator('td').last().click();
  await tableTools.getByRole('button', { name: /^Column width/ }).click();
  const panel = editor.getByRole('group', { name: 'Column width', exact: true });
  await expect(panel).not.toContainText(/Row height|Table height|Fit page/);
  await expect(panel).toContainText('Fixed table width');
  await expect(panel.getByRole('button', { name: 'Average columns', exact: true })).toHaveCount(0);
  await expect(panel.getByRole('checkbox', { name: 'Span both columns', exact: true })).toHaveCount(0);
  await expect(tableTools.getByRole('button', { name: 'Average columns', exact: true })).toBeVisible();
  await expect(tableTools.getByRole('checkbox', { name: 'Span both columns', exact: true })).toBeVisible();
  const total = await panel.locator('.ve-panel-hint').innerText();
  await tableTools.getByRole('button', { name: 'Average columns', exact: true }).click();
  await draft();
  await checkRule();
  assert.ok(Math.abs((await colCell.boundingBox()).width - tableBefore.width / 2) < 0.1);
  await panel.getByRole('combobox', { name: 'Unit' }).selectOption('%');
  const field = panel.getByRole('spinbutton', { name: 'Column width' });
  await field.fill('55');
  await field.press('Enter');
  const tableDraft = await draft();
  await expect(panel.locator('.ve-panel-hint')).toHaveText(total);
  await checkRule();
  assert.ok(Math.abs((await colCell.boundingBox()).width - tableBefore.width * 0.45) < 0.1);
  await shot('table');
  await compareViewport('table');
  await editor.locator('.ve-toolbar-top').getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toContain('\\dimexpr');
  const savedTable = fs.readFileSync(path.join(root, 'main.tex'), 'utf8');
  assert.ok(savedTable.includes('\\midrule') && savedTable.includes('\\bottomrule'), savedTable);
  assert.ok(savedTable.includes('\\cellcolor[HTML]{ED7D31}'), savedTable);
  assert.ok(savedTable.includes('$a^2+b^2$') || savedTable.includes('a^2+b^2'), savedTable);
  assert.ok(!savedTable.includes('\\resizebox{0.8\\linewidth}'), savedTable);
  assert.ok(!/\\resizebox\{[\d.]+cm\}/.test(savedTable), savedTable);
  assert.match(savedTable, /\\dimexpr [\d.]+bp-1\\tabcolsep\\relax/);
  assert.ok(!savedTable.includes('\\rule{0pt}'), savedTable);
  assert.ok(!/\\\\\[\d+(?:\.\d+)?cm\]/.test(savedTable), savedTable);
  assert.ok(savedTable.includes('Tabbed row'), savedTable);
  assert.ok(savedTable.includes('\\begin{center}'), savedTable);
  assert.ok(savedTable.includes('\\small'), savedTable);
  assert.ok(savedTable.includes('\\begin{tabular}{@{}'), savedTable);
  await matchesSaved(tableDraft);
  await checkRule();
  await expect(page.locator('.ve-table-block[data-outer="center"]', { hasText: 'PAPILOT_PORT' })).toBeVisible();

  // Even an oversized input can only use the neighbouring column's spare width.
  const fixedWidth = (await centerTable.locator('.ve-table-frame').boundingBox()).width;
  await centerRows.nth(1).locator('td').first().click();
  const columnPanel = editor.getByRole('group', { name: 'Column width', exact: true });
  if (!(await columnPanel.count())) await tableTools.getByRole('button', { name: /^Column width/ }).click();
  await expect(columnPanel).toBeVisible();
  await columnPanel.getByRole('combobox', { name: 'Unit' }).selectOption('pt');
  const hugeWidth = columnPanel.getByRole('spinbutton', { name: 'Column width' });
  await hugeWidth.fill('5000');
  await hugeWidth.press('Enter');
  await draft();
  const columnLimit = await centerTable.evaluate(el => {
    const host = el.closest('.ve-page');
    return parseFloat(host.dataset.textWidth) * host.getBoundingClientRect().width / host.offsetWidth;
  });
  const cappedWidth = (await centerTable.locator('.ve-table-frame').boundingBox()).width;
  assert.ok(Math.abs(cappedWidth - fixedWidth) < 0.1, JSON.stringify({ cappedWidth, fixedWidth }));
  await checkRule();
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  await draft();

  // A column narrower than its content wraps the cell text instead of overflowing.
  await centerRows.nth(1).locator('td').nth(1).click();
  if (!(await columnPanel.isVisible())) await tableTools.getByRole('button', { name: /^Column width/ }).click();
  await columnPanel.getByRole('combobox', { name: 'Unit' }).selectOption('pt');
  const narrowField = columnPanel.getByRole('spinbutton', { name: 'Column width' });
  await narrowField.fill('24');
  await narrowField.press('Enter');
  await expect.poll(() => centerRows.nth(1).locator('td').nth(1).evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await draft();
  assert.ok((await centerRows.nth(1).locator('td').nth(1).boundingBox()).height > 14);
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  await draft();

  // The outer table handle resizes fixed-width p columns by absolute pixels.
  const outerCell = centerRows.nth(1).locator('td').nth(1);
  await outerCell.click();
  const outerBefore = await centerTable.locator('table').boundingBox();
  const outerGrip = editor.locator('.ve-grid-tools .ve-object-handle[data-handle="e"]');
  const outerBox = await dragBox(outerGrip);
  await page.mouse.move(outerBox.x + outerBox.width / 2, outerBox.y + outerBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(outerBox.x + outerBox.width / 2 - 20, outerBox.y + outerBox.height / 2, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => (await centerTable.locator('table').boundingBox())?.width ?? 0).toBeLessThan(outerBefore.width - 8);
  const locallyResized = await centerTable.locator('table').boundingBox();
  assert.ok(Math.abs((locallyResized.x + locallyResized.width / 2) - (outerBefore.x + outerBefore.width / 2)) < 1.5,
    JSON.stringify({ outerBefore, locallyResized }));
  await draft();
  const outerAfter = await centerTable.locator('table').boundingBox();
  assert.ok(outerAfter.width < outerBefore.width - 8 && outerAfter.width > outerBefore.width - 30,
    JSON.stringify({ outerBefore, outerAfter }));
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  await draft();

  // A 0–1 width ratio scales the table proportionally; the fill button uses
  // the whole container width without exceeding it.
  const ratioField = editor.getByRole('spinbutton', { name: 'Width ratio', exact: true });
  await outerCell.click();
  await ratioField.fill('0.5');
  await draft();
  const halfTable = await centerTable.locator('table').boundingBox();
  assert.ok(Math.abs(halfTable.width - columnLimit * 0.5) < 2, JSON.stringify({ halfTable, columnLimit }));
  await editor.getByRole('button', { name: 'Fill container width', exact: true }).click();
  await draft();
  const fullTable = await centerTable.locator('table').boundingBox();
  assert.ok(Math.abs(fullTable.width - columnLimit) < 2, JSON.stringify({ fullTable, columnLimit }));
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  await draft();

  // Dragging a selected row's bottom edge raises that row's height.
  const rowCell = centerRows.nth(1).locator('td').first();
  await rowCell.click();
  const rowBeforeBox = await centerRows.nth(1).boundingBox();
  let rowEdge = await rowCell.boundingBox();
  await page.mouse.move(rowEdge.x + rowEdge.width / 2, rowEdge.y + rowEdge.height / 2);
  await page.waitForTimeout(150);
  rowEdge = await rowCell.boundingBox();
  const rowInset = Math.min(2, rowEdge.height / 5);
  const rowY = rowEdge.y + rowEdge.height - rowInset;
  await page.mouse.move(rowEdge.x + rowEdge.width / 2, rowY, { steps: 4 });
  await expect(rowCell).toHaveCSS('cursor', 'row-resize');
  await page.mouse.down();
  await page.mouse.move(rowEdge.x + rowEdge.width / 2, rowY + 18, { steps: 6 });
  await page.mouse.up();
  await expect(centerRows.nth(1)).toHaveAttribute('data-height', /cm$/);
  assert.ok((await centerRows.nth(1).boundingBox()).height > rowBeforeBox.height + 10);
  await draft();
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  await draft();

  // Multiple selected rows resize together from the bottom edge of the last one.
  const firstSelected = centerRows.nth(1).locator('td').first();
  const lastSelected = centerRows.nth(2).locator('td').first();
  await firstSelected.click();
  await lastSelected.click({ modifiers: ['Shift'] });
  const multiBefore = await centerRows.evaluateAll(rows => rows.slice(1, 3).map(row => row.getBoundingClientRect().height));
  await page.mouse.move((await lastSelected.boundingBox()).x + 20, (await lastSelected.boundingBox()).y + 5);
  await page.waitForTimeout(150);
  const lastEdge = await lastSelected.boundingBox();
  const lastInset = Math.min(2, lastEdge.height / 5);
  const lastY = lastEdge.y + lastEdge.height - lastInset;
  await page.mouse.move(lastEdge.x + lastEdge.width / 2, lastY, { steps: 4 });
  await expect(lastSelected).toHaveCSS('cursor', 'row-resize');
  await page.mouse.down();
  await page.mouse.move(lastEdge.x + lastEdge.width / 2, lastY + 16, { steps: 6 });
  await page.mouse.up();
  await expect(centerRows.nth(1)).toHaveAttribute('data-height', /cm$/);
  await expect(centerRows.nth(2)).toHaveAttribute('data-height', /cm$/);
  const multiAfter = await centerRows.evaluateAll(rows => rows.slice(1, 3).map(row => row.getBoundingClientRect().height));
  assert.ok(multiAfter.every((height, index) => height > multiBefore[index] + 2), JSON.stringify({ multiBefore, multiAfter }));
  assert.ok(multiAfter.reduce((sum, height) => sum + height, 0) > multiBefore.reduce((sum, height) => sum + height, 0) + 8,
    JSON.stringify({ multiBefore, multiAfter }));
  // Dragging back up keeps the two-row selection and shrinks both rows again.
  await page.mouse.move(lastEdge.x + lastEdge.width / 2, lastEdge.y + 5);
  await page.waitForTimeout(100);
  const grownEdge = await lastSelected.boundingBox();
  const grownY = grownEdge.y + grownEdge.height - Math.min(2, grownEdge.height / 5);
  await page.mouse.move(grownEdge.x + grownEdge.width / 2, grownY, { steps: 4 });
  await expect(lastSelected).toHaveCSS('cursor', 'row-resize');
  await page.mouse.down();
  await page.mouse.move(grownEdge.x + grownEdge.width / 2, grownY - 100, { steps: 6 });
  await page.mouse.up();
  const multiShrunk = await centerRows.evaluateAll(rows => rows.slice(1, 3).map(row => row.getBoundingClientRect().height));
  assert.ok(multiShrunk.every((height, index) => height < multiAfter[index] - 2), JSON.stringify({ multiAfter, multiShrunk }));
  await expect(editor.locator('.ve-table-block td.ve-cell-selected')).toHaveCount(2);
  // Rows dragged back to their natural minimum must not keep a height rule.
  await expect(centerRows.nth(1)).not.toHaveAttribute('data-height', /cm$/);
  await expect(centerRows.nth(2)).not.toHaveAttribute('data-height', /cm$/);
  await draft();
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  await draft();

  // Shift+Enter inserts a line break inside a cell while editing it.
  const breakCell = centerRows.nth(1).locator('td').nth(1);
  await breakCell.dblclick();
  const breakEditor = editor.getByRole('textbox', { name: 'Edit cell', exact: true });
  await expect(breakEditor).toBeVisible();
  await breakEditor.fill('Line one');
  await breakEditor.press('Shift+Enter');
  await breakEditor.type('Line two');
  await breakEditor.press('Enter');
  await expect(breakCell.locator('br')).toHaveCount(1);
  await expect(breakCell).toContainText('Line one');
  await draft();
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  await draft();

  // Per-cell, row and column borders.
  const borderCell = centerRows.nth(1).locator('td').nth(1);
  await borderCell.click();
  const borderTools = editor.getByRole('group', { name: 'Table tools', exact: true });
  await expect(borderTools).toBeVisible();
  await borderTools.getByRole('button', { name: /^Borders/ }).click();
  const cellBorders = editor.getByRole('group', { name: 'Borders', exact: true });
  await expect(cellBorders).toBeVisible();
  await cellBorders.getByRole('button', { name: 'Bottom', exact: true }).click();
  await expect.poll(() => borderCell.evaluate(el => getComputedStyle(el).borderBottomWidth)).not.toBe('0px');
  // A selected row gets its own horizontal rule across both columns.
  const secondDataRow = centerRows.nth(2).locator('td').nth(1);
  await secondDataRow.click();
  await cellBorders.getByRole('button', { name: 'Select row', exact: true }).click();
  await cellBorders.getByRole('button', { name: 'Bottom', exact: true }).click();
  await expect.poll(() => centerRows.nth(2).locator('td').first().evaluate(el => getComputedStyle(el).borderBottomWidth)).not.toBe('0px');
  // A selected column gets a vertical rule through every row.
  await borderCell.click();
  await cellBorders.getByRole('button', { name: 'Select column', exact: true }).click();
  await cellBorders.getByRole('button', { name: 'Left', exact: true }).click();
  await expect.poll(() => centerRows.nth(2).locator('td').nth(1).evaluate(el => getComputedStyle(el).borderLeftWidth)).not.toBe('0px');
  await editor.locator('.ve-toolbar-top').getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toContain('\\cline{2-2}');
  const cellBorderSource = fs.readFileSync(path.join(root, 'main.tex'), 'utf8');
  assert.ok(cellBorderSource.includes('\\cline{1-2}'), cellBorderSource);
  assert.ok(/\\multicolumn\{1\}\{[^\n]*\|/.test(cellBorderSource), cellBorderSource);
  await expect(settle()).resolves.toMatchObject({ status: 'ready' });
  await expect.poll(async () => page.locator('.ve-table-block[data-outer="center"] td[data-border-top="1"], .ve-table-block[data-outer="center"] td[data-border-bottom="1"], .ve-table-block[data-outer="center"] td[data-border-left="1"], .ve-table-block[data-outer="center"] td[data-border-right="1"]').count(), { timeout: 30000 }).toBeGreaterThan(0);

  // Border color can return to no explicit colour.
  await borderCell.click();
  const borderColor = cellBorders.getByRole('button', { name: 'Border color', exact: true });
  await borderColor.click();
  await page.locator('.wc-popover').getByRole('button', { name: '#C00000', exact: true }).click();
  await expect(centerTable).toHaveAttribute('data-border-color', '#C00000');
  await borderColor.click();
  await page.locator('.wc-popover').getByRole('button', { name: 'No color', exact: true }).click();
  await expect(centerTable).toHaveAttribute('data-border-color', '');

  // Select, delete, undo and align without changing image dimensions.
  const figure = page.locator('.ve-page .ve-figure[data-kind="figure"]').first();
  await expect(figure).toBeVisible();
  await figure.click({ position: { x: 20, y: 20 } });
  const figureTools = editor.getByRole('group', { name: 'Image tools', exact: true });
  await expect(figureTools).toBeVisible();
  const countFigures = await sheet.locator('.ve-figure').count();
  await page.keyboard.press('Delete');
  await expect(sheet.locator('.ve-figure')).toHaveCount(countFigures - 1);
  await page.keyboard.press('Control+z');
  await expect(sheet.locator('.ve-figure')).toHaveCount(countFigures);
  await figure.click({ position: { x: 20, y: 20 } });
  const figureFrame = figure.locator('.ve-figure-frame');
  await expect(figure).toHaveAttribute('data-graphic-box', '');
  await expect(editor.locator('.ve-object-handle')).toHaveCount(8);
  const imageBar = editor.getByRole('toolbar', { name: 'Image tools', exact: true });
  await expect(imageBar).toBeVisible();
  await checkIconButtons(imageBar, ['Left', 'Center', 'Right']);
  await expect(figureTools).not.toContainText(/Original size|Lock aspect ratio/);
  const toolCenters = await figureTools.locator(':scope > *').evaluateAll(items => items.map(item => {
    const rect = item.getBoundingClientRect();
    return rect.top + rect.height / 2;
  }));
  assert.ok(toolCenters.length > 3 && Math.max(...toolCenters) - Math.min(...toolCenters) < 8, JSON.stringify(toolCenters));
  await imageBar.getByRole('button', { name: 'Right', exact: true }).click();
  await figureTools.getByRole('checkbox', { name: 'Span both columns', exact: true }).check();
  const figureDraft = await draft();
  const draftImageWidth = await figureFrame.evaluate(el => el.getBoundingClientRect().width);
  await shot('figure');
  await compareViewport('figure');
  // A previous save can finish after the next edit starts. Even if the
  // final PDF matches, its predecessor must never replace the ready draft.
  const previousKey = (await settle()).key;
  const displayedKeys = await sheet.evaluateHandle(host => {
    const keys = new Set();
    const observer = new MutationObserver(records => {
      for (const record of records) keys.add(record.oldValue);
      keys.add(host.dataset.build);
    });
    observer.observe(host, { attributes: true, attributeFilter: ['data-build'], attributeOldValue: true });
    return { keys, observer };
  });
  await editor.locator('.ve-toolbar-top').getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toContain('\\makebox[\\linewidth][r]');
  const savedFigure = fs.readFileSync(path.join(root, 'main.tex'), 'utf8');
  assert.ok(savedFigure.includes('width=0.5\\linewidth'), savedFigure);
  assert.ok(savedFigure.includes('height=2cm'), savedFigure);
  assert.ok(savedFigure.includes('{figures/plot}'), savedFigure);
  assert.ok(savedFigure.includes('\\makebox[\\linewidth][r]'), savedFigure);
  assert.ok(savedFigure.includes('\\begin{figure*}'), savedFigure);
  assert.ok(savedFigure.includes('\\draw (0,0) rectangle (4,2);'), savedFigure);
  await matchesSaved(figureDraft);
  const duringSave = await displayedKeys.evaluate(({ keys, observer }) => {
    observer.disconnect();
    return [...keys];
  });
  await displayedKeys.dispose();
  assert.notEqual(previousKey, figureDraft.key);
  assert.ok(!duringSave.includes(previousKey), JSON.stringify({ previousKey, duringSave }));
  await expect.poll(async () => preview.locator('.ve-figure-preview-img').evaluate(img => img.complete ? img.naturalWidth : 0).catch(() => 0), { timeout: 60000 }).toBeGreaterThan(0);

  // LaSuit moves the graphic inside the original float. Resizing with an
  // edge changes one dimension, and Undo returns to the exact same PDF.
  await figureFrame.evaluate(el => el.scrollIntoView({ block: 'center' }));
  const inPage = locator => locator.evaluate(element => {
    const page = element.closest('.ve-page').querySelector('.ve-pdf-page[data-page="' + element.closest('.ve-block').dataset.page + '"]');
    const r = element.getBoundingClientRect(), p = page.getBoundingClientRect();
    return [r.left - p.left, r.top - p.top];
  });
  const originInPage = await inPage(figureFrame);
  const sourceBox = await figureFrame.boundingBox();
  assert.ok(Math.abs(sourceBox.width - draftImageWidth) < 1, JSON.stringify({ draftImageWidth, sourceBox }));
  await page.mouse.move(sourceBox.x + sourceBox.width / 2, sourceBox.y + sourceBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(sourceBox.x + sourceBox.width / 2 - 25, sourceBox.y + sourceBox.height / 2 + 12, { steps: 8 });
  await expect(figureFrame.locator('img')).toHaveCSS('opacity', '1');
  await shot('moving');
  await page.mouse.up();
  await expect(figure).toContainText('Demo figure');
  await expect(figure).toHaveAttribute('data-graphic', /\\hspace\*.*\\includegraphics/);
  await expect(figure).toHaveAttribute('data-graphic', /\\vspace\*/);
  await expect(sheet.locator('.ve-dragging')).toHaveCount(0);
  await draft();
  const movedImage = await figureFrame.boundingBox();
  assert.ok(Math.abs(movedImage.width - sourceBox.width) < 1, JSON.stringify({ sourceBox, movedImage, movedInPage: await inPage(figureFrame), originInPage }));
  const movedInPage = await inPage(figureFrame);
  assert.ok(Math.abs(movedInPage[0] - originInPage[0] + 25) < 1.5 &&
    Math.abs(movedInPage[1] - originInPage[1] - 12) < 1.5, JSON.stringify({ originInPage, movedInPage }));
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  assert.deepEqual((await draft()).pixels, figureDraft.pixels);
  await figureFrame.click();
  const resize = async (handle, dx, dy) => {
    const grip = editor.locator(`.ve-object-handle[data-handle="${handle}"]`);
    const box = await dragBox(grip);
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 5 });
    await page.mouse.up();
  };
  await resize('w', 24, 0);
  await draft();
  const resized = await figureFrame.boundingBox();
  assert.ok(Math.abs(sourceBox.width - resized.width - 24) < 2 && Math.abs(sourceBox.height - resized.height) < 1,
    JSON.stringify({ sourceBox, resized }));
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  assert.deepEqual((await draft()).pixels, figureDraft.pixels);

  // Image width ratio and fill preserve the aspect ratio and container limit.
  await figureFrame.click();
  const figureRatio = figureTools.getByRole('spinbutton', { name: 'Width ratio', exact: true });
  const figureStart = await figureFrame.boundingBox();
  await figureRatio.fill('0.25');
  await draft();
  const figureQuarter = await figureFrame.boundingBox();
  assert.ok(figureQuarter.width < figureStart.width * 0.65 && Math.abs(figureQuarter.height / figureQuarter.width - figureStart.height / figureStart.width) < 0.05,
    JSON.stringify({ figureStart, figureQuarter }));
  await figureTools.getByRole('button', { name: 'Fill container width', exact: true }).click();
  await draft();
  const figureFull = await figureFrame.boundingBox();
  assert.ok(figureFull.width > figureStart.width * 1.7 && figureFull.width <= columnLimit + 2,
    JSON.stringify({ figureStart, figureFull, columnLimit }));
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  assert.deepEqual((await draft()).pixels, figureDraft.pixels);

  // Top and bottom margins apply while typing, without a separate button.
  await figureFrame.click();
  const topMargin = figureTools.getByLabel('Top margin', { exact: true });
  const bottomMargin = figureTools.getByLabel('Bottom margin', { exact: true });
  await topMargin.fill('1');
  await expect(figure).toHaveAttribute('data-margin-top', '1cm');
  assert.equal(await figure.locator('.ve-figure-box').evaluate(el => el.style.marginTop), '1cm');
  await bottomMargin.fill('.5');
  await expect(figure).toHaveAttribute('data-margin-bottom', '0.5cm');
  assert.equal(await topMargin.inputValue(), '1');
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  await draft();

  const vectorFigure = page.locator('.ve-page .ve-figure-preview', { hasText: 'Vector figure' });
  await vectorFigure.scrollIntoViewIfNeeded();
  await vectorFigure.click({ position: { x: 20, y: 20 } });
  await expect(vectorFigure.locator('.ve-figure-handle')).toHaveCount(0);
  await expect(figureTools).not.toContainText(/Width|Height|Original size|Lock aspect ratio/);
  await expect.poll(async () => vectorFigure.locator('.ve-figure-preview-img').evaluate(img => img.complete ? img.naturalWidth : 0).catch(() => 0), { timeout: 60000 }).toBeGreaterThan(0);

  await cell.click();
  await tableBar.getByRole('button', { name: 'Column left', exact: true }).click();
  await expect(demoRows.nth(1).locator('td[data-bg]')).toHaveJSProperty('cellIndex', 2);
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  await cell.click();
  await tableBar.getByRole('button', { name: 'Row above', exact: true }).click();
  await expect(demoRows).toHaveCount(rowsBeforeTab + 2);
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  await draft();
  await cell.click();
  await shot('table-context');
  const oldSize = await demoTable.boundingBox();
  await resize('e', 20, 0);
  await draft();
  const wider = await demoTable.boundingBox();
  assert.ok(Math.abs(wider.width - oldSize.width - 20) < 1, JSON.stringify({ wider, oldSize }));
  const rowField = tableTools.getByRole('textbox', { name: 'Row height', exact: true });
  await rowField.fill('0.9');
  await rowField.press('Enter');
  await draft();
  assert.ok((await demoTable.boundingBox()).height > wider.height + 4);
  await expect(demoTable.locator('tr[data-height="0.9cm"]')).toHaveCount(1);
  const extended = await draft();
  await editor.locator('.ve-toolbar-top').getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toContain('\\rule{0pt}{0.9cm}');
  assert.match(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), /\\setlength\{\\tabcolsep\}.*\\arraystretch/);
  await matchesSaved(extended);
  // Grid-aware table structure editing: merge/split cells and add/delete
  // rows and columns on a fresh table, then compile the rewritten source.
  await vectorFigure.click({ position: { x: 20, y: 20 } });
  await expect(vectorFigure).toHaveClass(/ve-selected/);
  await editor.getByTitle('Insert table', { exact: true }).click();
  await expect(sheet.locator('.ve-figure-preview + .ve-table-block')).toHaveCount(1);
  await expect(tableTools).toBeVisible();
  const freshTable = page.locator('.ve-page .ve-table-block').last();
  await freshTable.scrollIntoViewIfNeeded();
  const freshRows = freshTable.locator('tbody tr');
  const freshCells = freshTable.locator('td');
  await expect(freshRows).toHaveCount(3);
  const freshCount = await freshCells.count();
  await freshCells.first().click();
  await freshCells.first().evaluate(cell => {
    const data = new DataTransfer();
    data.setData('text/plain', 'alpha\tbeta\ngamma\tdelta');
    cell.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect(freshCells.nth(4)).toHaveText('delta');
  await page.keyboard.press('Delete');
  await expect(freshCells.nth(4)).toHaveText('');
  await page.keyboard.press('Control+z');
  await expect(freshCells.nth(4)).toHaveText('delta');
  await page.keyboard.press('Control+y');
  await expect(freshCells.nth(4)).toHaveText('');
  await freshCells.nth(0).click();
  await freshCells.nth(4).click({ modifiers: ['Shift'] });
  const beforeMerge = await freshCells.allTextContents();
  await tableTools.getByRole('button', { name: 'Merge cells', exact: true }).click();
  await expect.poll(() => freshCells.count()).toBe(freshCount - 3);
  assert.equal(await freshTable.locator('td').first().getAttribute('rowspan'), '2');
  assert.equal(await freshTable.locator('td').first().getAttribute('colspan'), '2');
  await tableTools.getByRole('button', { name: 'Split cell', exact: true }).click();
  await expect.poll(() => freshCells.count()).toBe(freshCount);
  assert.deepEqual(await freshCells.allTextContents(), beforeMerge);
  await freshCells.nth(2).click();
  await tableBar.getByRole('button', { name: 'Column right', exact: true }).click();
  await expect.poll(() => freshCells.count()).toBe(freshCount + 3);
  await tableTools.getByRole('button', { name: 'Delete column', exact: true }).click();
  await expect.poll(() => freshCells.count()).toBe(freshCount);
  await freshCells.nth(0).click();
  await tableBar.getByRole('button', { name: 'Row below', exact: true }).click();
  await expect.poll(() => freshRows.count()).toBe(4);
  await tableTools.getByRole('button', { name: 'Delete row', exact: true }).click();
  await expect.poll(() => freshRows.count()).toBe(3);
  // Wait for this write before looking up the last successful build. A
  // previous build can still be ready while the save request is in flight.
  const tableSaved = page.waitForResponse(response => response.url().endsWith('/manuscript/source') && response.request().method() === 'POST');
  await editor.locator('.ve-toolbar-top').getByRole('button', { name: 'Save', exact: true }).click();
  assert.ok((await tableSaved).ok());
  // After recompiling, the visual editor still shows exactly the compiled PDF
  // pages, one page element per built page with its vector image loaded.
  const rebuilt = await settle();
  await expect(editor.locator('.ve-status')).toHaveText('Saved', { timeout: 60000 });
  await expect(sheet).toHaveAttribute('data-build', rebuilt.key, { timeout: 60000 });
  await expect(page.locator('.ve-page')).toHaveAttribute('data-layout', 'pdf');
  await expect.poll(async () => page.locator('.ve-page > .ve-pdf-page').count(), { timeout: 30000 }).toBe(rebuilt.pages.length);
  await expect.poll(async () => page.locator('.ve-pdf-page-img').first().evaluate(img => img.complete ? img.naturalWidth : 0).catch(() => 0), { timeout: 30000 }).toBeGreaterThan(0);

  // Scrolling further in visual mode and leaving returns to the same PDF page.
  await canvas.evaluate(el => { el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event('scroll')); });
  await expect.poll(() => sheet.locator('.ve-pdf-page-img').last().evaluate(img =>
    img.complete && img.naturalWidth > 0), { timeout: 30000 }).toBe(true);
  await expect.poll(() => canvas.evaluate(el =>
    el.scrollTop > 100 && el.scrollTop + el.clientHeight >= el.scrollHeight - 1)).toBe(true);
  await page.getByRole('button', { name: 'PDF', exact: true }).click();
  await expect(page.locator('.visual-editor')).toHaveCount(0);
  await expect.poll(async () => Number(await page.locator('.pdf-pager input').inputValue().catch(() => '0')), { timeout: 30000 }).toBeGreaterThan(1);
  // Opening visual editing again starts at the current PDF passage, not the top.
  await page.getByRole('button', { name: 'Visual editor', exact: true }).click();
  await expect(page.locator('.visual-editor')).toBeVisible();
  await expect(page.locator('.ve-page > .ve-block').first()).toBeVisible({ timeout: 60000 });
  await expect.poll(async () => page.locator('.ve-canvas').evaluate(el => el.scrollTop), { timeout: 30000 }).toBeGreaterThan(100);
  const currentBuild = await settle();
  await expect(sheet).toHaveAttribute('data-build', currentBuild.key, { timeout: 30000 });
  const lastGood = await sheet.getAttribute('data-build');
  // A real TeX error must keep both the editable draft and the last good
  // PDF. Fixing it with Undo must recompile without writing the project.
  const disk = fs.readFileSync(path.join(root, 'main.tex'), 'utf8');
  const inline = paragraph.locator('.ve-math-inline').first();
  await inline.dblclick();
  await prompt.locator('textarea').fill('\\papilotInvalidCommand');
  await prompt.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(editor).toHaveAttribute('data-preview', 'failed', { timeout: 90000 });
  assert.equal(await sheet.getAttribute('data-build'), lastGood);
  await expect(inline).toHaveAttribute('data-latex', /papilotInvalidCommand/);
  await shot('compile-error');
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  await draft();
  assert.equal(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), disk);
  await expect(inline).toHaveAttribute('data-latex', /x\^2/);
  await page.emulateMedia({ colorScheme: 'dark' });
  await paragraph.scrollIntoViewIfNeeded();
  await shot('dark');
  await page.setViewportSize({ width: 390, height: 844 });
  const views = page.getByRole('group', { name: 'Manuscript view', exact: true });
  await views.getByRole('button', { name: 'PDF', exact: true }).click();
  await expect(editor).toBeVisible();
  await paragraph.scrollIntoViewIfNeeded();
  await expect.poll(() => sheet.evaluate(el => el.getBoundingClientRect().width)).toBeLessThanOrEqual(390);
  await shot('mobile');
  const fitted = (await sheet.boundingBox()).width;
  await editor.getByRole('button', { name: 'Zoom in', exact: true }).click();
  await expect.poll(async () => (await sheet.boundingBox()).width).toBeCloseTo(fitted * 1.25, 0);
  await editor.getByRole('button', { name: 'Fit width', exact: true }).click();
  await expect.poll(async () => (await sheet.boundingBox()).width).toBeCloseTo(fitted, 0);
  assert.equal(await sheet.getAttribute('data-build'), lastGood);

  // A second paper exercises Chinese text, a two-column layout and an
  // included chapter through XeLaTeX, without changing the main document.
  await page.goto('about:blank');
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.emulateMedia({ colorScheme: 'light' });
  const chineseRoot = String.raw`\documentclass[twocolumn,fontset=fandol]{ctexart}
\begin{document}
\input{chapter}
\end{document}
`;
  const chapter = '中文段落需要保持原来的换行和版面。\n\n' +
    Array.from({ length: 8 }, (_, i) => '第' + (i + 1) + '段。' + '这是用来验证中文双栏换行的正文。'.repeat(9)).join('\n\n') +
    '\n\n跨页段落。' + '文字应该出现在原来的位置。'.repeat(36) + '\n';
  write('main.tex', chineseRoot);
  write('chapter.tex', chapter);
  await manuscripts.refresh('paper', root);
  const chineseBuild = await settle();
  await page.goto(origin);
  await page.getByRole('button', { name: 'Visual editor', exact: true }).click();
  const chinese = sheet.locator('.ve-paragraph', { hasText: '中文段落' });
  await expect(chinese).toHaveAttribute('data-placed', 'true', { timeout: 30000 });
  await expect(sheet).toHaveAttribute('data-build', chineseBuild.key);
  await expect(sheet).toHaveAttribute('data-two-column', 'true');
  const rightColumn = sheet.locator('.ve-paragraph', { hasText: '第8段' });
  const paper = await sheet.locator('.ve-pdf-page').first().boundingBox();
  assert.ok((await rightColumn.boundingBox()).x > paper.x + paper.width / 2);
  const continuation = sheet.locator('.ve-pdf-page').nth(1);
  await continuation.evaluate(el => el.scrollIntoView({ block: 'start' }));
  const secondPage = await continuation.boundingBox();
  const continued = await manuscripts.words('paper', chineseBuild.key, 1);
  const firstChinese = continued.words.find(([s]) => /\p{Script=Han}/u.test(s));
  assert.ok(firstChinese);
  const moveToLineStart = async word => {
    const box = await continuation.boundingBox();
    await page.mouse.move(box.x + (word[1] + 1) * box.width / continued.width,
      box.y + (word[2] - word[3] / 3) * box.height / continued.height);
  };
  const startX = secondPage.x + firstChinese[1] * secondPage.width / continued.width;
  const baseline = secondPage.y + firstChinese[2] * secondPage.height / continued.height;
  const checkLineStart = async () => {
    // Selection changes replace the caret node. Find it and measure it in
    // one browser task so the old node cannot detach between those steps.
    const caret = await sheet.evaluate(el => el.querySelector('.ve-caret').getBoundingClientRect().toJSON());
    assert.ok(Math.abs(caret.x - startX) < 2 && caret.y < baseline && caret.y + caret.height >= baseline,
      JSON.stringify({ caret, startX, baseline }));
  };
  await moveToLineStart(firstChinese);
  await page.mouse.down();
  try {
    // While held, the native contenteditable can point at a different line.
    await expect(sheet.locator('.ve-caret')).toHaveCount(1);
    await checkLineStart();
  } finally { await page.mouse.up(); }
  const spanning = sheet.locator('.ve-paragraph', { hasText: '跨页段落' });
  assert.ok(await spanning.evaluate(el => el.contains(getSelection().anchorNode)));
  await expect(sheet.locator('.ve-caret')).toHaveCount(1);
  await checkLineStart();
  const beforeArrow = await canvas.evaluate(el => el.scrollTop);
  await page.keyboard.press('Shift+ArrowRight');
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  await expect(sheet.locator('.ve-highlight')).toHaveCount(1);
  assert.equal(await page.evaluate(() => getSelection().toString()), firstChinese[0][0]);
  assert.equal(await canvas.evaluate(el => el.scrollTop), beforeArrow, 'Selecting a visible character moved the paper');
  await page.keyboard.press('ArrowLeft');
  await expect(sheet.locator('.ve-caret')).toHaveCount(1);
  await checkLineStart();
  // Repeat without waiting between the two keys. Both can reach the
  // editor before the next frame, ending at the original text offset.
  await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('ArrowLeft');
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  assert.equal(await canvas.evaluate(el => el.scrollTop), beforeArrow);
  await expect(sheet.locator('.ve-caret')).toHaveCount(1);
  await checkLineStart();
  const suffix = continued.words.slice(continued.words.indexOf(firstChinese)).map(word => word[0]).join('');
  assert.ok(chapter.trimEnd().endsWith(suffix));
  const expected = chapter.trimEnd().slice(0, -suffix.length) + '校订' + suffix;
  const scrollBeforeInput = await canvas.evaluate(el => el.scrollTop);
  // Keep both edits on the same published PDF, even on fast builds.
  let releaseTyping;
  const typingGate = new Promise(resolve => { releaseTyping = resolve; });
  const holdTyping = async route => { await typingGate; await route.continue().catch(() => {}); };
  await page.route('**/manuscript/source/preview', holdTyping);
  await page.keyboard.insertText('校订');
  assert.equal(await spanning.textContent(), expected.split('\n\n').at(-1));
  await expect(spanning).toHaveAttribute('data-typing', '校订');
  await shot('continuation-input');
  assert.equal(await canvas.evaluate(el => el.scrollTop), scrollBeforeInput, 'Typing at the start of page two moved the paper');
  const next = continued.words.find(word => word[2] > firstChinese[2] + firstChinese[3] && /\p{Script=Han}/u.test(word[0]));
  assert.ok(next);
  await moveToLineStart(next);
  await page.mouse.down();
  await page.mouse.up();
  const remainder = await spanning.evaluate(block => {
    const range = getSelection().getRangeAt(0).cloneRange();
    range.setEnd(block, block.childNodes.length);
    return range.toString();
  });
  assert.equal(remainder, continued.words.slice(continued.words.indexOf(next)).map(word => word[0]).join(''));
  await page.keyboard.insertText('续写');
  const secondInk = sheet.locator('.ve-format-preview text').filter({ hasText: '续写' });
  // The browser can reveal its native caret until the next paint. Check
  // the printed line against the original page position after that frame.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  assert.equal(await canvas.evaluate(el => el.scrollTop), scrollBeforeInput, 'Typing on the next line moved the paper');
  const secondInkBox = await secondInk.boundingBox({ timeout: 3000 });
  const nextBaseline = secondPage.y + next[2] * secondPage.height / continued.height;
  assert.ok(secondInkBox.y < nextBaseline && secondInkBox.y + secondInkBox.height >= nextBaseline,
    JSON.stringify({ secondInkBox, nextBaseline }));
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Backspace');
  assert.equal(await spanning.textContent(), expected.split('\n\n').at(-1));
  releaseTyping();
  await page.unroute('**/manuscript/source/preview', holdTyping);
  await draft();
  await shot('continuation');
  await compareViewport('continuation');
  await sheet.locator('.ve-pdf-page').first().evaluate(el => el.scrollIntoView({ block: 'start' }));
  await chinese.click();
  assert.ok(await selectText('原来的'));
  await page.keyboard.insertText('修改后的');
  await expect(chinese).toContainText('需要保持修改后的换行');
  const chineseDraft = await draft();
  await shot('chinese');
  await compareViewport('chinese');
  assert.equal(fs.readFileSync(path.join(root, 'chapter.tex'), 'utf8'), chapter);
  await page.keyboard.press('Control+s');
  await expect.poll(() => fs.readFileSync(path.join(root, 'chapter.tex'), 'utf8')).toContain('需要保持修改后的换行');
  await matchesSaved(chineseDraft);
  assert.equal(fs.readFileSync(path.join(root, 'chapter.tex'), 'utf8').trimEnd(), expected.replace('原来的换行', '修改后的换行'));
  assert.equal(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), chineseRoot);
  // Exercise the two nesting orders a selection can create. With boxed
  // underlines, a whole sentence vanishes beyond the right page edge.
  await page.goto('about:blank');
  const italicText = '中文下划线应该跟随正文自动换行，保留文字原有的斜体格式。'.repeat(3);
  const englishText = 'Underlined words should wrap with the text and remain visible on every line. '.repeat(3).trim();
  const underlineMain = String.raw`\documentclass[fontset=fandol]{ctexart}
\usepackage{hyperref}
\setlength{\textwidth}{260pt}
\pagestyle{empty}
\begin{document}
\input{chapter}
\end{document}
`;
  write('main.tex', underlineMain);
  write('chapter.tex', `测试开头。\\textit{${italicText}}结束。\n\n${englishText}\n`);
  await manuscripts.refresh('paper', root);
  const originalLines = await settle();
  await page.goto(origin);
  await page.getByRole('button', { name: 'Visual editor', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-build', originalLines.key, { timeout: 30000 });
  const italicPara = sheet.locator('.ve-paragraph', { hasText: '测试开头' });
  await italicPara.click();
  await italicPara.evaluate(p => {
    const range = document.createRange();
    range.setStartBefore(p.querySelector('em'));
    range.setEnd(p.lastChild, p.lastChild.length);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  });
  await editor.getByRole('button', { name: 'Underline', exact: true }).click();
  await expect(italicPara.locator('u em')).toHaveText(italicText);
  const englishPara = sheet.locator('.ve-paragraph', { hasText: 'Underlined words' });
  await englishPara.click();
  assert.ok(await selectText(englishText));
  await page.keyboard.press('Control+u');
  await expect(englishPara.locator('u')).toHaveText(englishText);
  const underlined = await draft();
  const checkUnderlines = async key => {
    const printed = await manuscripts.words('paper', key, 0);
    const text = printed.words.map(([word]) => word).join('').replace(/\s/g, '');
    assert.ok(text.includes(italicText + '结束。') && text.includes(englishText.replaceAll(' ', '')), text);
    const strokes = await sheet.locator('.ve-pdf-page-img').first().evaluate(async img => {
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = 3 * img.naturalWidth;
      canvas.height = 3 * img.naturalHeight;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const lines = [];
      let previous = -10;
      for (let y = 0; y < canvas.height; y++) {
        let run = 0;
        for (let x = 0; x < canvas.width; x++) {
          const offset = (y * canvas.width + x) * 4;
          run = data[offset + 3] > 80 && data[offset] < 160 ? run + 1 : 0;
          if (run < 90) continue;
          if (y - previous > 5) lines.push(y / 3);
          previous = y;
          break;
        }
      }
      return lines;
    });
    const baselines = pattern => new Set(printed.words.filter(([word]) => pattern.test(word)).map(word => Math.round(word[2])));
    for (const pattern of [/\p{Script=Han}/u, /[a-z]/i]) {
      const rows = [...baselines(pattern)];
      assert.ok(rows.length >= 3 && rows.every(y => strokes.some(line => line >= y - 1 && line <= y + 6)), JSON.stringify({ rows, strokes }));
    }
    console.log('Wrapped Chinese and English underlines on', strokes.length, 'printed lines.');
  };
  await checkUnderlines(underlined.key);
  await shot('underline');
  await compareViewport('underline');
  await editor.locator('.ve-toolbar-top').getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => fs.readFileSync(path.join(root, 'chapter.tex'), 'utf8')).toContain(`\\papilotit{\\uline{${italicText}}}`);
  await matchesSaved(underlined);
  await checkUnderlines(await sheet.getAttribute('data-build'));
  await page.reload();
  await page.getByRole('button', { name: 'Visual editor', exact: true }).click();
  await expect(italicPara.locator('em u')).toHaveText(italicText, { timeout: 30000 });
  await expect(englishPara.locator('u')).toHaveText(englishText);
  // Applying shading to an already underlined CJK run must not turn
  // the whole sentence back into a single, unbreakable TeX box.
  await italicPara.click();
  assert.ok(await selectText(italicText));
  await editor.getByRole('button', { name: 'Shading', exact: true }).click();
  await page.getByRole('dialog', { name: 'Text shading', exact: true }).getByRole('group', { name: 'Standard colors', exact: true }).getByRole('button', { name: '#FFFF00', exact: true }).click();
  const shadedLines = await draft();
  await checkUnderlines(shadedLines.key);
  await shot('underline-shading');
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  assert.deepEqual((await draft()).pixels, underlined.pixels);

  // Removing and reapplying a legacy boxed underline can recreate the
  // original DOM. It must still produce breakable source when saved.
  await page.goto('about:blank');
  write('main.tex', underlineMain);
  const cellText = '单元格里有下划线的文字也应该正常换行。';
  write('chapter.tex', `测试开头。\\underline{\\textit{${italicText}}}结束。\n\n${englishText}\n\n` +
    String.raw`\begin{table}
\begin{tabular}{p{4cm}l}
\underline{\textit{${cellText}}} & A \\
\end{tabular}
\end{table}
`);
  await manuscripts.refresh('paper', root);
  const legacyBuild = await settle();
  await page.goto(origin);
  await page.getByRole('button', { name: 'Visual editor', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-build', legacyBuild.key, { timeout: 30000 });
  await expect(italicPara.locator('u em')).toHaveText(italicText);
  await italicPara.click();
  assert.ok(await selectText(italicText));
  await page.keyboard.press('Control+u');
  await expect(italicPara.locator('u')).toHaveCount(0);
  assert.ok(await selectText(italicText));
  await page.keyboard.press('Control+u');
  const legacyCell = sheet.locator('td', { hasText: cellText });
  await legacyCell.click();
  const cellUnderline = tableTools.getByRole('button', { name: 'Underline', exact: true });
  await cellUnderline.click();
  await expect(legacyCell).not.toHaveAttribute('data-underline', 'true');
  await cellUnderline.click();
  await expect(legacyCell).toHaveAttribute('data-underline', 'true');
  const repaired = await draft();
  await editor.locator('.ve-toolbar-top').getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => fs.readFileSync(path.join(root, 'chapter.tex'), 'utf8')).toContain(`\\papilotit{\\uline{${italicText}}}`);
  assert.ok(fs.readFileSync(path.join(root, 'chapter.tex'), 'utf8').includes(`\\papilotit{\\uline{${cellText}}}`));
  await matchesSaved(repaired);

  // Stop the network before the first edit. The paper must show each change
  // immediately, even when the compiler hasn't seen it and Save is untouched.
  await page.goto('about:blank');
  const formatSource = String.raw`\documentclass[fontset=fandol,11pt]{ctexart}
\usepackage{booktabs,hyperref}
\pagestyle{empty}
\begin{document}
田田田田

田田田田斜体测试保存之前正文也应实时显示格式。需要跨行显示的连续文字，选中多个字检查是否变形。下一行的正常字体不应受到影响。

\textbf{田田田田粗体}

\begin{table}[ht]
\centering
\begin{tabular}{p{28mm}p{32mm}p{42mm}}
\toprule
阶段 & 负责人 & 主要工作 \\
\midrule
资料收集 & 林晓 & 访谈与归档 \\
样本分析 & 周宁 $x^2$ & 整理数据 \\
\bottomrule
\end{tabular}
\end{table}

ABBCDE
\end{document}`;
  write('main.tex', formatSource);
  await manuscripts.refresh('paper', root);
  const unformatted = await settle();
  await page.goto(origin);
  await page.getByRole('button', { name: 'Visual editor', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-build', unformatted.key, { timeout: 30000 });
  const formatted = sheet.locator('.ve-paragraph', { hasText: '斜体测试' });
  await expect.poll(() => formatted.evaluate(el => el.style.getPropertyValue('--ve-pdf-size'))).not.toBe('');
  const action = name => editor.getByRole('button', { name, exact: true });
  const formatCell = text => sheet.locator('td', { hasText: text });
  const dataCell = formatCell('资料收集');
  let resume;
  const gate = new Promise(resolve => { resume = resolve; });
  const previewUrl = '**/manuscript/source/preview';
  const delay = async route => { await gate; await route.continue().catch(() => {}); };
  await page.route(previewUrl, delay);
  try {
    const letters = sheet.locator('.ve-paragraph', { hasText: 'ABBCDE' });
    await letters.click();
    assert.ok(await selectText('ABBCDE'));
    const originalRight = await sheet.locator('.ve-highlight').last().evaluate(el => el.getBoundingClientRect().right);
    assert.ok(await selectText('BB'));
    await page.keyboard.press('Backspace');
    await expect(sheet.locator('.ve-format-preview text')).toHaveText('CDE');
    const covered = await sheet.locator('.ve-format-preview rect').evaluateAll(rects => Math.max(...rects.map(r => r.getBoundingClientRect().right)));
    assert.ok(covered >= originalRight - 1, 'An old letter survived the shift to the left');
    await formatted.click();
    assert.ok(await selectText('田田田田斜体测试'));
    await action('Italic').click();
    const italicInk = sheet.locator('.ve-format-preview').filter({ hasText: '斜体测试' }).locator('text');
    assert.equal((await italicInk.allTextContents()).join(''), '田田田田斜体测试');
    assert.ok(await italicInk.evaluateAll(runs => runs.every(run => getComputedStyle(run).fontStyle === 'italic' && run.getBoundingClientRect().width > 0)));
    assert.ok(await selectText('田田田田粗体'));
    await page.keyboard.press('Control+i');
    await expect(sheet.locator('.ve-paragraph strong em')).toHaveText('田田田田粗体');
    await dataCell.click();
    for (const name of ['Bold', 'Italic', 'Underline']) await expect(action(name)).toHaveCount(1);
    await expect(editor.getByRole('combobox', { name: /^(Cell )?font( size)?$/i })).toHaveCount(2);
    await expect(tableTools.getByRole('combobox', { name: 'Cell font', exact: true })).toBeVisible();
    await action('Bold').click();
    await expect(sheet.locator('td[data-bold=true]')).toHaveCount(1);
    await expect(action('Bold')).toHaveAttribute('aria-pressed', 'true');
    assert.ok(await selectText('收集'));
    await expect(action('Clear formatting')).toBeVisible();
    await page.keyboard.press('Control+b');
    await expect(dataCell.locator('strong,b')).toHaveText('资料');
    await expect(dataCell).not.toHaveAttribute('data-bold', 'true');
    await dataCell.click();
    await action('Bold').click();
    await expect(dataCell.locator('strong,b')).toHaveCount(0);
    assert.ok(await selectText('资料'));
    await action('Clear formatting').click();
    await expect(dataCell.locator('strong,b')).toHaveText('收集');
    await dataCell.click();
    await action('Bold').click();
    assert.ok(await selectText('资料'));
    await editor.getByRole('combobox', { name: 'Font', exact: true }).selectOption('tt');
    await expect(dataCell.locator('span[data-font=tt]')).toHaveText('资料');
    await dataCell.click();
    await action('Select row').click();
    const family = tableTools.getByRole('combobox', { name: 'Cell font', exact: true });
    await family.selectOption('sf');
    await expect(sheet.locator('td[data-font=sf]')).toHaveCount(3);
    await expect(dataCell.locator('span[data-font]')).toHaveCount(0);
    await family.selectOption('');
    await action('Select row').click();
    await page.keyboard.press('Control+u');
    await expect(sheet.locator('tbody tr').nth(1).locator('td[data-underline=true]')).toHaveCount(3);
    await action('Select column').click();
    await action('Bold').click();
    await expect(sheet.locator('td:first-child[data-bold=true]')).toHaveCount(3);
    await expect(sheet.locator('td[data-bold=true]')).toHaveCount(3);
    await action('Select table').click();
    await page.keyboard.press('Control+i');
    await expect(sheet.locator('td.ve-cell-selected[data-italic=true]')).toHaveCount(9);
    await expect(action('Italic')).toHaveAttribute('aria-pressed', 'true');
    await expect(sheet.locator('td.ve-cell-pending')).toHaveCount(9);
    const style = await dataCell.evaluate(el => {
      const css = getComputedStyle(el);
      return [css.color, css.fontWeight, css.fontStyle, css.textDecorationLine];
    });
    assert.deepEqual(style, ['rgb(17, 17, 17)', '700', 'italic', 'underline']);
    await expect(sheet.locator('.ve-table-block.ve-modified')).toHaveCount(0);
    await expect(sheet).toHaveAttribute('data-build', unformatted.key);
    await expect(sheet.locator('td .katex')).toHaveCSS('opacity', '1');
    await shot('format-live');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('group', { name: 'Manuscript view', exact: true }).getByRole('button', { name: 'PDF', exact: true }).click();
    await expect(action('Italic')).toHaveCount(1);
    await dataCell.scrollIntoViewIfNeeded();
    await shot('format-mobile');
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.emulateMedia({ colorScheme: 'light' });
    await action('Italic').click();
    await expect(sheet.locator('td[data-italic=true]')).toHaveCount(0);
    await action('Italic').click();
    const lastCell = formatCell('整理数据');
    await lastCell.click();
    assert.ok(await selectText('数据'));
    await action('Underline').click();
    await expect(lastCell.locator('u')).toHaveText('数据');
    await expect(sheet.locator('td[data-underline=true]')).toHaveCount(3);
    await expect(sheet).toHaveAttribute('data-build', unformatted.key);
  } finally {
    resume();
    await page.unroute(previewUrl, delay);
  }
  const fontDraft = await draft();
  await expect(sheet.locator('.ve-format-preview')).toHaveCount(0);
  assert.equal(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), formatSource);
  assert.ok((await formatted.boundingBox()).y < (await dataCell.boundingBox()).y, 'Formatting moved the table above its text');
  // Three lines start with the same square glyph. The upper part should
  // lean to the right in italics and bold italics, even with upright Kai.
  const printedText = await manuscripts.words('paper', fontDraft.key, 0);
  const glyphs = printedText.words.filter(([word]) => word.startsWith('田'));
  const sample = glyphs.filter((word, i) => !i || word[2] > glyphs[i - 1][2] + word[3]);
  assert.equal(sample.length, 3, JSON.stringify(glyphs));
  const slopes = await sheet.locator('.ve-pdf-page-img').first().evaluate(async (image, { sample, width, height }) => {
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 100;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    return sample.map(([, x, y, size]) => {
      ctx.clearRect(0, 0, 100, 100);
      ctx.drawImage(image, x / width * image.naturalWidth, (y - size * .9) / height * image.naturalHeight,
        size / width * image.naturalWidth, size / height * image.naturalHeight, 0, 0, 100, 100);
      const { data } = ctx.getImageData(0, 0, 100, 100);
      const leftEdge = y => {
        for (let x = 0; x < 100; x++) {
          const i = 4 * (100 * y + x);
          if (data[i + 3] > 80 && data[i] < 160) return x;
        }
        return 100;
      };
      const edge = start => Array.from({ length: 15 }, (_, i) => leftEdge(start + i)).sort((a, b) => a - b)[7];
      return edge(22) - edge(65);
    });
  }, { sample, width: printedText.width, height: printedText.height });
  assert.ok(slopes.slice(1).every(slope => slope > slopes[0] + 4), 'No visible italic slant in the PDF: ' + slopes);
  await shot('format-pdf');
  await compareViewport('format-pdf');
  await editor.locator('.ve-toolbar-top').getByRole('button', { name: 'Save', exact: true }).click();
  const savedFormat = () => fs.readFileSync(path.join(root, 'main.tex'), 'utf8');
  await expect.poll(savedFormat).toContain('\\papilotit{\\textbf{\\uline{资料收集}}}');
  assert.ok(savedFormat().includes('\\begin{table}[ht]'));
  assert.ok(savedFormat().includes('\\papilotit{整理\\uline{数据}}'));
  await matchesSaved(fontDraft);
  await page.reload();
  await page.getByRole('button', { name: 'Visual editor', exact: true }).click();
  await expect(dataCell).toHaveAttribute('data-italic', 'true', { timeout: 30000 });
  await expect(dataCell).toHaveAttribute('data-bold', 'true');
  await expect(dataCell).toHaveAttribute('data-underline', 'true');
  await expect(formatted.locator('em')).toHaveText('田田田田斜体测试');

  // Recolour a selection containing existing foreground colours. Changing
  // the colour must also work after a save or a new selection at its edges.
  await page.goto('about:blank');
  const colourSource = String.raw`\documentclass[fontset=fandol]{ctexart}
\usepackage{xcolor}
\pagestyle{empty}
\begin{document}
\textcolor[HTML]{FF0000}{\textbf{红色文字}}和\textcolor[HTML]{0070C0}{\underline{蓝色}}

\textcolor[HTML]{FF0000}{before middle after}

\textbf{\textcolor[RGB]{128,64,32}{first word }}last

\textcolor{blue!50}{局部重设颜色}

\begin{table}[ht]
\centering
\begin{tabular}{ll}
\textcolor[HTML]{FF0000}{表格内容} & 保留 \\
\end{tabular}
\end{table}
\end{document}`;
  write('main.tex', colourSource);
  await manuscripts.refresh('paper', root);
  const colourBuild = await settle();
  await page.goto(origin);
  await page.getByRole('button', { name: 'Visual editor', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-build', colourBuild.key, { timeout: 30000 });
  const coloured = sheet.locator('.ve-paragraph', { hasText: '红色文字' });
  const sentence = sheet.locator('.ve-paragraph', { hasText: 'before' });
  const colouredCell = sheet.locator('td', { hasText: '表格内容' });
  const pickColour = async colour => {
    await editor.getByRole('button', { name: 'Text color', exact: true }).click();
    const palette = editor.getByRole('dialog', { name: /^(Cell text color|Text color)$/ });
    const group = colour ? palette.getByRole('group', { name: 'Standard colors', exact: true }) : palette;
    await group.getByRole('button', { name: colour || 'Automatic', exact: true }).click();
  };
  const selectAllText = async locator => {
    await locator.click();
    await locator.evaluate(el => {
      getSelection().selectAllChildren(el);
      document.dispatchEvent(new Event('selectionchange'));
    });
  };
  await selectAllText(coloured);
  await pickColour('#00B050');
  const colourRuns = locator => locator.locator('[data-color]').evaluateAll(spans =>
    spans.map(span => [span.textContent, span.dataset.color]));
  const uniform = hex => [['红色文字', hex], ['和', hex], ['蓝色', hex]];
  assert.deepEqual(await colourRuns(coloured), uniform('#00B050'));
  assert.equal(await page.evaluate(() => getSelection().toString()), '红色文字和蓝色');
  await pickColour('#7030A0');
  assert.deepEqual(await colourRuns(coloured), uniform('#7030A0'));
  await expect(coloured.locator('strong')).toHaveText('红色文字');
  await expect(coloured.locator('u')).toHaveText('蓝色');
  await sentence.click();
  assert.ok(await selectText('middle'));
  await pickColour('#0070C0');
  assert.deepEqual(await colourRuns(sentence), [['before ', '#FF0000'], ['middle', '#0070C0'], [' after', '#FF0000']]);
  await pickColour(null);
  assert.deepEqual(await colourRuns(sentence), [['before ', '#FF0000'], [' after', '#FF0000']]);
  const spaced = sheet.locator('.ve-paragraph', { hasText: 'first word' });
  await spaced.click();
  await expect(spaced.locator('[data-color]')).toHaveAttribute('data-color', 'rgb(128,64,32)');
  assert.ok(await selectText('first word '));
  await pickColour(null);
  await expect(spaced.locator('[data-color]')).toHaveCount(0);
  const tint = sheet.locator('.ve-paragraph', { hasText: '局部重设颜色' });
  await tint.click();
  assert.ok(await selectText('重设'));
  await pickColour('#00B050');
  assert.deepEqual(await colourRuns(tint), [['局部', 'blue!50'], ['重设', '#00B050'], ['颜色', 'blue!50']]);
  await colouredCell.click();
  assert.ok(await selectText('内容'));
  await pickColour('#7030A0');
  await pickColour('#00B050');
  assert.deepEqual(await colourRuns(colouredCell), [['表格', '#FF0000'], ['内容', '#00B050']]);
  await pickColour(null);
  assert.deepEqual(await colourRuns(colouredCell), [['表格', '#FF0000']]);
  await expect(colouredCell).not.toHaveAttribute('data-color');
  await expect(sheet.locator('[data-color] [data-color]')).toHaveCount(0);
  await shot('recolor-live');
  const recoloured = await draft();
  assert.equal(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), colourSource);
  await shot('recolor-pdf');
  await compareViewport('recolor');
  await editor.locator('.ve-toolbar-top').getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toContain('\\textcolor[HTML]{7030A0}{红色文字}');
  const recolouredSource = fs.readFileSync(path.join(root, 'main.tex'), 'utf8');
  assert.ok(recolouredSource.includes('\\textcolor[HTML]{FF0000}{before} middle \\textcolor[HTML]{FF0000}{after}'));
  assert.ok(recolouredSource.includes('\\textbf{first word} last'));
  assert.ok(recolouredSource.includes('\\textcolor{blue!50}{局部}\\textcolor[HTML]{00B050}{重设}\\textcolor{blue!50}{颜色}'));
  assert.ok(recolouredSource.includes('\\textcolor[HTML]{FF0000}{表格}内容'));
  assert.ok(!recolouredSource.includes('0070C0'));
  await matchesSaved(recoloured);
  await page.reload();
  await page.getByRole('button', { name: 'Visual editor', exact: true }).click();
  await expect(sentence).toHaveText('before middle after', { timeout: 30000 });
  await expect(spaced).toHaveText('first word last');
  await selectAllText(coloured);
  await pickColour('#0070C0');
  assert.deepEqual(await colourRuns(coloured), uniform('#0070C0'));
  await editor.getByRole('button', { name: 'Text color', exact: true }).click();
  const hexInput = editor.getByRole('textbox', { name: 'Hex color', exact: true });
  await hexInput.fill('#842537');
  await hexInput.press('Enter');
  assert.deepEqual(await colourRuns(coloured), uniform('#842537'));
  await pickColour(null);
  await expect(coloured.locator('[data-color]')).toHaveCount(0);
  await expect(coloured.locator('strong')).toHaveText('红色文字');
  await expect(coloured.locator('u')).toHaveText('蓝色');
  await colouredCell.click();
  await pickColour('#0070C0');
  await expect(colouredCell).toHaveAttribute('data-color', '#0070C0');
  await expect(colouredCell.locator('[data-color]')).toHaveCount(0);
  await draft();
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('group', { name: 'Manuscript view', exact: true }).getByRole('button', { name: 'PDF', exact: true }).click();
  await colouredCell.scrollIntoViewIfNeeded();
  await shot('recolor-mobile');
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.emulateMedia({ colorScheme: 'light' });

  // Compare against the template dimensions, including a centered short
  // caption whose printed width differs from the width available to the float.
  for (const star of ['', '*']) {
    await page.goto('about:blank');
    write('main.tex', String.raw`\documentclass[twocolumn,letterpaper]{article}
\usepackage{graphicx,array}
\setlength{\textwidth}{6.75in}
\setlength{\columnsep}{.25in}
\begin{document}
\begin{table${star}}[t]
\raggedright
\caption{Column sizes for different experiments in this document.}
\begin{tabular}{lc>{\centering\arraybackslash}p{36bp}c}
\hline One & Two & Three & Four \\
A & B & C & D \\ \hline
\end{tabular}
\end{table${star}}
\begin{figure${star}}[t]
\centering
\includegraphics[width=.3\linewidth,height=.20\linewidth]{figures/plot}
\caption{An illustration}
\end{figure${star}}
A sample manuscript discusses several alternative approaches for solving problems with irregular boundary conditions.
\clearpage
\end{document}
`);
    await manuscripts.refresh('paper', root);
    await settle();
    await page.goto(origin);
    await expect(page.locator('.pdf-view .textLayer span').first()).toBeVisible({ timeout: 30000 });
    await page.getByRole('button', { name: 'Visual editor', exact: true }).click();
    const grid = sheet.locator('.ve-table-block table');
    await expect(grid).toHaveAttribute('data-measured', 'true', { timeout: 30000 });
    const width = async loc => (await loc.boundingBox()).width;
    const expected = (star ? 486 : 234) * await width(sheet.locator('.ve-pdf-page').first()) / 612;
    await grid.locator('td').nth(5).click();
    const right = tableTools.getByRole('button', { name: 'Table · Right', exact: true });
    const initialLeft = (await grid.boundingBox()).x;
    const caption = sheet.locator('.ve-table-caption');
    const captionGap = async () => (await grid.boundingBox()).y - (await caption.boundingBox()).y;
    const gap = await captionGap();
    await right.click();
    assert.ok(Math.abs(await captionGap() - gap) < 0.6);
    await draft();
    const edge = async loc => { const box = await loc.boundingBox(); return box.x + box.width; };
    assert.ok(Math.abs(await edge(grid) - initialLeft - expected) < 0.6);
    const fill = editor.getByRole('button', { name: 'Fill container width', exact: true });
    await fill.click();
    assert.ok(Math.abs(await captionGap() - gap) < 0.6);
    await draft();
    assert.ok(Math.abs(await width(grid) - expected) < 0.6);
    const image = sheet.locator('.ve-figure-frame').first();
    // The table toolbar may cover the image center until focus moves away.
    await image.click({ position: { x: (await width(image)) - 3, y: 2 } });
    await fill.click();
    const filled = await draft();
    assert.ok(Math.abs(await width(image) - expected) < 0.6);
    await editor.locator('.ve-toolbar-top').getByRole('button', { name: 'Save', exact: true }).click();
    await matchesSaved(filled);
    await shot('container' + (star ? '-wide' : '-column'));
  }

  // Round-trip the float through the paginated environment in each layout.
  for (const columns of ['twocolumn','onecolumn']) {
    await page.goto('about:blank');
    write('main.tex', String.raw`\documentclass[${columns},letterpaper]{article}
\usepackage{graphicx,array}
\setlength{\textwidth}{6.75in}
\setlength{\columnsep}{.25in}
\begin{document}
\begin{table}[t]
\raggedright
\caption[Sizes]{Column sizes for different experiments in this document.}\label{t:data}
{\setlength{\tabcolsep}{4pt}\begin{tabular}{lc>{\centering\arraybackslash}p{36bp}c}
\hline One & Two & Three & Four \\
A & B & C & D \\ \hline
\end{tabular}}
\end{table}
\begin{figure}[t]
\centering
\includegraphics[width=.3\linewidth,height=.20\linewidth]{figures/plot}
\caption{An illustration}
\end{figure}
A sample manuscript discusses several alternative approaches for solving problems with irregular boundary conditions.
\clearpage
\end{document}
`);
    await manuscripts.refresh('paper', root);
    await settle();
    await page.goto(origin);
    await expect(page.locator('.pdf-view .textLayer span').first()).toBeVisible({ timeout: 30000 });
    await page.getByRole('button', { name: 'Visual editor', exact: true }).click();
    const grid = sheet.locator('.ve-table-block table');
    await expect(grid).toHaveAttribute('data-measured', 'true', { timeout: 30000 });
    const btn = name => editor.getByRole('button', { name, exact: true });
    const saveNow = editor.locator('.ve-toolbar-top').getByRole('button', { name: 'Save', exact: true });
    const image = sheet.locator('.ve-figure-frame').first();
    const src = () => fs.readFileSync(path.join(root, 'main.tex'), 'utf8');
    const orig = src();
    if (columns === 'twocolumn') {
      await image.click();
      await btn('Switch to large figure').click();
      await draft();
      await btn('Switch to small figure').click();
      await draft();
    }
    await grid.locator('td').nth(5).click();
    if (columns === 'twocolumn') {
      await btn('Switch to wide table').click();
      await draft();
      await btn('Switch to narrow table').click();
      await draft();
    }
    await btn('Switch to long table').click();
    if (columns === 'twocolumn') {
      const route = '**/manuscript/source/preview';
      await page.route(route, r => r.fulfill({json:{failed:true}}));
      await saveNow.click();
      await expect(editor.locator('.ve-status')).toContainText('did not compile',{timeout:10000});
      assert.equal(src(),orig);
      await page.unroute(route);
      await btn('Switch to short table').click();
      await draft();
      await btn('Switch to long table').click();
    }
    const longer = await draft();
    await shot('convert-' + columns);
    await saveNow.click();
    await expect.poll(src,{timeout: 25000}).toContain('\\begingroup% Papilot');
    await matchesSaved(longer);
    assert.ok(src().includes(columns === 'twocolumn' ? '\\begin{supertabular}' : '\\begin{longtable}'));
    assert.ok(src().includes('\\label{t:data}'));
    await page.reload();
    await expect(page.locator('.pdf-view .textLayer span').first()).toBeVisible({ timeout: 30000 });
    await page.getByRole('button', { name: 'Visual editor', exact: true }).click();
    await expect(grid).toBeVisible({timeout: 30000});
    await grid.click();
    await btn('Switch to short table').click();
    const shorter = await draft();
    await saveNow.click();
    await expect.poll(src,{timeout: 25000}).not.toContain('\\begingroup% Papilot');
    await matchesSaved(shorter);
    assert.equal(src().split('\\begin{document}')[1], orig.split('\\begin{document}')[1]);
  }

  // A merged heading can move its right divider. Check the outer columns
  // and the printed rules before and after the saved document is reopened.
  await page.goto('about:blank');
  const ruledTable = String.raw`\documentclass[fontset=fandol]{ctexart}
\usepackage{array,graphicx}
\begin{document}
\begin{table}[htbp]
\centering
\caption{列宽调整}\label{tab:cols}
\begin{tabular}{|l|c|r|l|}
\hline
\multicolumn{2}{|c|}{分组} & 数量 & 说明 \\
\hline
数据来源 & 第二列 & 第三列数据 & 保持原位 \\
\hline
类别 & 示例 & 中文内容 & 范围 \\
\hline
\end{tabular}
\end{table}
表格下方的文字。
\begin{figure}[htbp]
\centering
\includegraphics[width=0.26\linewidth]{figures/plot}
\caption{示例图}
\end{figure}
\end{document}
`;
  write('main.tex', ruledTable);
  await manuscripts.refresh('paper', root);
  const ruledBuild = await settle();
  const ruledBlock = sheet.locator('.ve-table-block');
  const ruledGrid = ruledBlock.locator('table');
  const enterRuledEditor = async () => {
    // Compare screen coordinates only after the same PDF viewport is ready.
    await expect(page.locator('.pdf-view .textLayer span').first()).toBeVisible({ timeout: 30000 });
    await page.getByRole('button', { name: 'Visual editor', exact: true }).click();
    await expect(ruledGrid).toHaveAttribute('data-measured', 'true', { timeout: 30000 });
  };
  await page.goto(origin);
  await enterRuledEditor();
  await expect(sheet).toHaveAttribute('data-build', ruledBuild.key, { timeout: 30000 });
  await expect(sheet.locator('.ve-figure')).toHaveAttribute('data-graphic-box', '');
  const checkTargets = async () => {
    const missed = await ruledGrid.locator('td').evaluateAll(cells => cells.filter(cell => {
      const rect = cell.getBoundingClientRect();
      return !cell.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
    }).map(cell => cell.textContent));
    assert.deepEqual(missed, [], 'An adjacent figure covered table cells');
  };
  await checkTargets();
  const printedBefore = await printedRule(ruledBlock);
  const gridEdges = () => ruledGrid.locator('tr').nth(1).evaluate(row => [
    row.getBoundingClientRect().left, ...[...row.cells].map(cell => cell.getBoundingClientRect().right),
  ]);
  const before = await gridEdges();
  const mergedBox = await dragBox(ruledGrid.locator('td[colspan="2"]'));
  const x = mergedBox.x + mergedBox.width - 1, y = mergedBox.y + mergedBox.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 12, y, { steps: 4 });
  await shot('column-drag');
  await page.mouse.up();
  const verifyGrid = async () => {
    await checkTargets();
    const after = await gridEdges();
    assert.ok(before.every((edge, i) => Math.abs(after[i] - edge - (i === 2 ? 12 : 0)) < 0.2), JSON.stringify({ before, after }));
    const printedAfter = await printedRule(ruledBlock);
    assert.ok(printedBefore.every((edge, i) => Math.abs(printedAfter[i] - edge) <= 1), JSON.stringify({ printedBefore, printedAfter }));
    console.log('Four-column table, before and after', before, after, printedBefore, printedAfter);
  };
  const ruledDraft = await draft();
  await verifyGrid();
  await editor.locator('.ve-toolbar-top').getByRole('button', { name: 'Save', exact: true }).click();
  await matchesSaved(ruledDraft);
  const saved = fs.readFileSync(path.join(root, 'main.tex'), 'utf8');
  assert.ok(saved.includes('\\multicolumn{2}{|>{\\centering\\arraybackslash}p{') && saved.includes('}{分组}'), saved);
  const rest = saved.indexOf('\\hline\n数据来源');
  assert.ok(rest > 0);
  assert.equal(saved.slice(rest), ruledTable.slice(ruledTable.indexOf('\\hline\n数据来源')));
  assert.ok(saved.includes('\\begin{table}[htbp]'));
  assert.ok(saved.includes('\\begin{tabular}{|l|') && saved.includes('|l|}'), saved);
  await page.reload();
  await enterRuledEditor();
  await verifyGrid();
  // Keep uncompiled widths across a zoom between two adjacent drags.
  const savedEdges = await gridEdges();
  const slide = async (column, dx, cancel = false) => {
    const box = await dragBox(ruledGrid.locator('tr').nth(1).locator('td').nth(column));
    const x = box.x + box.width - 1, y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y, { steps: 2 });
    if (cancel) await page.keyboard.press('Escape');
    await page.mouse.up();
  };
  await slide(0, 5);
  await editor.getByRole('button', { name: 'Zoom in', exact: true }).click();
  await slide(1, 5);
  await editor.getByRole('button', { name: 'Fit width', exact: true }).click();
  await draft();
  const twice = await gridEdges();
  assert.ok(savedEdges.every((edge, i) => Math.abs(twice[i] - edge - [0, 5, 4, 0, 0][i]) < 0.25), JSON.stringify({ savedEdges, twice }));
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  await editor.getByRole('button', { name: 'Undo', exact: true }).click();
  await draft();
  await verifyGrid();
  // A rectangle spanning two logical columns moves as a unit only on
  // its outer edges. Measure the HTML grid and the compiled PDF separately.
  {
    const row = ruledGrid.locator('tr').nth(1).locator('td');
    const selected = ruledGrid.locator('.ve-cell-selected');
    const edges = async expected => {
      const actual = await gridEdges();
      assert.ok(actual.every((edge, i) => Math.abs(edge - expected[i]) < 0.1), JSON.stringify({ expected, actual }));
    };
    const printed = async () => {
      const actual = await printedRule(ruledBlock);
      assert.ok(actual.every((edge, i) => Math.abs(edge - printedBefore[i]) <= 1), JSON.stringify({ printedBefore, actual }));
    };
    const start = await gridEdges();
    await row.nth(1).click();
    await row.nth(2).click({ modifiers: ['Shift'] });
    await expect(selected).toHaveCount(2);
    await slide(2, 10, true);
    await edges(start);
    await expect(selected).toHaveCount(2);
    const ratio = (start[2] - start[1]) / (start[3] - start[1]);
    const right = [start[0], start[1], start[2] + 6, start[3] + 12, start[4]];
    await slide(2, 12);
    await edges(right);
    await draft();
    await printed();
    await expect(selected).toHaveCount(2);
    await editor.getByRole('button', { name: 'Undo', exact: true }).click();
    await draft();
    await edges(start);
    await editor.getByRole('button', { name: 'Redo', exact: true }).click();
    await draft();
    await edges(right);
    await row.nth(1).click();
    await row.nth(2).click({ modifiers: ['Shift'] });
    await slide(0, -6);
    const left = [start[0], start[1] - 6, right[2] - 3, right[3], start[4]];
    await edges(left);
    await slide(1, 4);
    await edges([left[0], left[1], left[2] + 4, left[3], left[4]]);
    await expect(selected).toHaveCount(2);
    await tableTools.getByRole('button', { name: /^Column width/ }).click();
    await tableTools.getByRole('button', { name: 'Average columns', exact: true }).press('Enter');
    const equal = [left[0], left[1], (left[1] + left[3]) / 2, left[3], left[4]];
    await edges(equal);
    await expect(selected).toHaveCount(2);
    const even = await draft();
    await printed();
    await shot('columns-linked');
    await editor.locator('.ve-toolbar-top').getByRole('button', { name: 'Save', exact: true }).click();
    await expect.poll(() => fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).not.toBe(saved);
    await matchesSaved(even);
    await page.reload();
    await enterRuledEditor();
    await edges(equal);
    await printed();
    await checkTargets();
    console.log('Linked columns, outer and inner dividers, undo/redo and saved average', { start, right, left, equal });

    // The merged heading covers two logical columns. It can distribute
    // them evenly, but specifying one numeric column width stays disabled.
    await ruledGrid.locator('td[colspan="2"]').click();
    await tableTools.getByRole('button', { name: /^Column width/ }).click();
    await expect(panel.getByRole('spinbutton', { name: 'Column width' })).toBeDisabled();
    await tableTools.getByRole('button', { name: 'Average columns', exact: true }).click();
    await edges([equal[0], (equal[0] + equal[2]) / 2, equal[2], equal[3], equal[4]]);
    await draft();
    await printed();
    await editor.getByRole('button', { name: 'Undo', exact: true }).click();
    await draft();
    await edges(equal);
  }
  await ruledGrid.locator('tr').nth(1).locator('td').nth(1).click();
  await tableTools.getByRole('button', { name: /^Column width/ }).click();
  await shot('columns');
  await page.emulateMedia({ colorScheme: 'dark' });
  await shot('columns-dark');
  await page.setViewportSize({ width: 390, height: 844 });
  await views.getByRole('button', { name: 'PDF', exact: true }).click();
  await expect(editor).toBeVisible();
  await expect(panel).toBeVisible();
  const toolbar = editor.locator('.ve-toolbar');
  await expect.poll(() => toolbar.evaluate(bar => {
    const top = bar.querySelector('.ve-toolbar-top').getBoundingClientRect();
    const commands = bar.querySelector('.ve-command-rows').getBoundingClientRect();
    return top.bottom <= commands.top && bar.scrollWidth <= bar.clientWidth;
  })).toBe(true);
  await shot('columns-mobile');

  // Average only the selected rows, preserving the struts' combined height,
  // the space after each strut, the untouched rows and the printed width.
  {
    await page.goto('about:blank');
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.emulateMedia({ colorScheme: 'light' });
    const source = ruledTable.replace('数据来源', '\\rule{0pt}{1cm} 数据来源')
      .replace('类别', '\\rule{0pt}{20mm} 类别')
      .replace('\\end{tabular}', '\\rule{0pt}{0.9cm} 末行 & A & B & C \\\\\n\\hline\n\\end{tabular}');
    write('main.tex', source);
    await manuscripts.refresh('paper', root);
    await settle();
    await page.goto(origin);
    await enterRuledEditor();
    const rows = ruledGrid.locator('tr');
    const heights = () => rows.evaluateAll(list => list.map(row => row.getBoundingClientRect().height));
    const before = await heights();
    const bounds = await printedRule(ruledBlock);
    const average = tableTools.getByRole('button', { name: 'Average row heights', exact: true });
    const selectRows = async () => {
      await rows.nth(1).locator('td').nth(1).click();
      await rows.nth(2).locator('td').nth(1).click({ modifiers: ['Shift'] });
      await expect(ruledGrid.locator('.ve-cell-selected')).toHaveCount(2);
    };
    await selectRows();
    await average.press('Enter');
    const even = await draft();
    const checkRows = async () => {
      const after = await heights();
      assert.ok(Math.abs(after[0] - before[0]) < 0.1 && Math.abs(after[3] - before[3]) < 0.1 &&
        Math.abs(after[1] - after[2]) < 0.1 && Math.abs(after[1] + after[2] - before[1] - before[2]) < 0.1,
      JSON.stringify({ before, after }));
      assert.deepEqual(await printedRule(ruledBlock), bounds);
    };
    await checkRows();
    await shot('rows-selected');
    await editor.getByRole('button', { name: 'Undo', exact: true }).click();
    await draft();
    await expect(rows.nth(1)).toHaveAttribute('data-height', '1cm');
    await expect(rows.nth(2)).toHaveAttribute('data-height', '20mm');
    await editor.getByRole('button', { name: 'Redo', exact: true }).click();
    await draft();
    await checkRows();
    const saveRows = editor.locator('.ve-toolbar-top').getByRole('button', { name: 'Save', exact: true });
    await saveRows.click();
    await expect.poll(() => fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toBe(
      source.replace('{1cm}', '{1.500cm}').replace('{20mm}', '{1.500cm}'));
    await matchesSaved(even);
    await page.reload();
    await enterRuledEditor();
    await selectRows();
    await average.click();
    await expect(saveRows).toBeDisabled();
    await checkRows();
    console.log('Selected rows after save and repeated averaging', { before, after: await heights(), bounds });
  }

  // A merged heading wraps inside its columns instead of widening the table,
  // so narrowing an adjacent column saves with the requested total width.
  await page.goto('about:blank');
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.emulateMedia({ colorScheme: 'light' });
  const wideTitle = ruledTable.replace('{分组}', '{这一组跨列标题决定前两列的总宽度}');
  write('main.tex', wideTitle);
  await manuscripts.refresh('paper', root);
  const wideBuild = await settle();
  await page.goto(origin);
  await expect(page.locator('.pdf-view .textLayer span').first()).toBeVisible({ timeout: 60000 });
  await page.evaluate(() => document.fonts.ready);
  await page.getByRole('button', { name: 'Visual editor', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-build', wideBuild.key, { timeout: 30000 });
  await expect(ruledGrid).toHaveAttribute('data-measured', 'true');
  // Keep the pixel drag at the same scale across reloads and font loads.
  const wideZoom = editor.getByRole('button', { name: 'Fit width', exact: true });
  await wideZoom.click();
  await expect(wideZoom).toHaveText('100%');
  await page.evaluate(() => document.fonts.ready);
  const wide = await dragBox(ruledGrid.locator('td[colspan="2"]'));
  await page.mouse.move(wide.x + wide.width - 1, wide.y + wide.height / 2);
  await page.mouse.down();
  await page.mouse.move(wide.x + wide.width - 26, wide.y + wide.height / 2, { steps: 3 });
  await page.mouse.up();
  const wideDraft = await draft();
  await editor.locator('.ve-toolbar-top').getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toContain('\\multicolumn{2}{|>{\\centering\\arraybackslash}p{');
  const savedWide = fs.readFileSync(path.join(root, 'main.tex'), 'utf8');
  assert.ok(savedWide.includes('\\dimexpr'), savedWide);
  assert.ok((await dragBox(ruledGrid.locator('td[colspan="2"]'))).height > wide.height, 'The merged heading should wrap');
  await shot('width-wrap');
  await matchesSaved(wideDraft);

  // Dragging the outer border of a selected edge column grows the whole
  // table by absolute pixels while the frame handles stay separate.
  await page.goto('about:blank');
  write('main.tex', String.raw`\documentclass{article}
\usepackage{array}
\begin{document}
A sentence before the table pushes it below the toolbar.

\begin{center}
\begin{tabular}{|c|c|}
\hline
A & B \\
C & D \\
E & F \\
\hline
\end{tabular}
\end{center}
\end{document}
`);
  await manuscripts.refresh('paper', root);
  await settle();
  await page.goto(origin);
  await enterRuledEditor();
  const edgeCell = ruledGrid.locator('tr').first().locator('td').first();
  await edgeCell.click();
  const edgeBefore = await ruledGrid.boundingBox();
  const edgeBox = await dragBox(edgeCell);
  await page.mouse.move(edgeBox.x + 1, edgeBox.y + edgeBox.height / 2);
  await expect(edgeCell).toHaveCSS('cursor', 'col-resize');
  await page.mouse.down();
  await page.mouse.move(edgeBox.x + 1 - 24, edgeBox.y + edgeBox.height / 2, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => (await ruledGrid.boundingBox())?.width ?? 0).toBeGreaterThan(edgeBefore.width + 12);
  const edgeGrown = await ruledGrid.boundingBox();
  assert.ok(Math.abs(edgeGrown.width - edgeBefore.width - 24) < 4, JSON.stringify({ edgeBefore, edgeGrown }));
  const edgeDraft = await draft();
  await editor.locator('.ve-toolbar-top').getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toContain('\\dimexpr');
  await matchesSaved(edgeDraft);

  // The covered cells of a multirow may themselves be a multicolumn.
  // Editing a neighbour must keep those TeX slots and the partial rules.
  await page.goto('about:blank');
  const mergedSource = String.raw`\documentclass{article}
\usepackage{multirow}
\begin{document}
\begin{center}
\begin{tabular}{|c|c|c|}
\hline
\multicolumn{2}{|c|}{\multirow{2}{*}{Group}} & B \\
\cline{3-3}
\multicolumn{2}{|c|}{} & C \\
\hline
\multirow{2}{*}{D} & E & \multirow{2}{*}{F} \\
\cline{2-2}
 & G &  \\
\hline
\end{tabular}
\end{center}
\end{document}
`;
  write('main.tex', mergedSource);
  await manuscripts.refresh('paper', root);
  const mergedBuild = await settle();
  await page.goto(origin);
  await page.getByRole('button', { name: 'Visual editor', exact: true }).click();
  await expect(sheet).toHaveAttribute('data-build', mergedBuild.key, { timeout: 30000 });
  const mergedRows = sheet.locator('.ve-table tbody tr');
  const checkSpans = async () => {
    assert.deepEqual(await mergedRows.evaluateAll(rows => rows.map(row => row.cells.length)), [2, 1, 3, 1]);
    await expect(mergedRows.first().locator('td[rowspan="2"][colspan="2"]')).toHaveText('Group');
    await expect(mergedRows.last().locator('td')).toHaveText('G');
  };
  await checkSpans();
  await mergedRows.nth(1).locator('td').dblclick();
  await expect(cellInput).toHaveValue('C');
  await cellInput.fill('Updated');
  await cellInput.press('Enter');
  const mixedDraft = await draft();
  await editor.locator('.ve-toolbar-top').getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toContain('Updated');
  const mergedSaved = fs.readFileSync(path.join(root, 'main.tex'), 'utf8');
  assert.equal(mergedSaved.slice(mergedSaved.indexOf('\\begin{tabular}'), mergedSaved.indexOf('\\end{tabular}')),
    mergedSource.slice(mergedSource.indexOf('\\begin{tabular}'), mergedSource.indexOf('\\end{tabular}')).replace(' & C ', ' & Updated '));
  await matchesSaved(mixedDraft);
  await page.reload();
  await page.getByRole('button', { name: 'Visual editor', exact: true }).click();
  await expect(mergedRows).toHaveCount(4, { timeout: 30000 });
  await checkSpans();
  await expect(mergedRows.nth(1).locator('td')).toHaveText('Updated');
  await shot('row-column-span');

  // A single list runs from the bottom of the left column to the top of
  // the right. The invisible HTML wraps the same items very differently.
  await page.goto('about:blank');
  const listSource = String.raw`\documentclass[twocolumn]{article}
\setlength{\textheight}{340pt}
\setlength{\textwidth}{480pt}
\setlength{\columnsep}{25pt}
\begin{document}
\section{Electronic Submission}
An introductory paragraph belongs only to the left column. Here are some general submission rules for authors.

\begin{itemize}
\item Include a short introduction and a clear explanation of the submission.
\item If the paper has appendices, submit the appendix together with the body and references as a single file. Reviewers may miss separate documents.
\item The main body has a limit of eight pages including figures and tables. The references may use more space and appear after the manuscript body.
\item Check that all fonts in the PDF are embedded.
\item Place captions below each figure and above each table. Include enough detail to interpret each caption.
\item References should include page numbers where possible and be complete. Put multiple citations in chronological order.
\item Do not change the style or reduce the vertical spacing to make the paper shorter.
\item Keep your abstract brief and self-contained, one paragraph and roughly 4--6 sentences. Gross violations will require correction at the final stage. The title should have content words capitalized.
\end{itemize}

\subsection{Submitting Papers}
Using \texttt{pdflatex} rather than \texttt{latex}, often gives better
results. This program avoids the Type-3 font problem, and supports more
advanced features in the \texttt{microtype} package. Check the output.
\begin{enumerate}
\item First numbered entry.
\item Second numbered entry with 2.5 units.
\item Third numbered entry.
\end{enumerate}
\end{document}
`;
  write('main.tex', listSource);
  await manuscripts.refresh('paper', root);
  const listBuild = await settle();
  await page.goto(origin);
  await page.getByRole('button', { name: 'Visual editor', exact: true }).click();
  const items = sheet.locator('ul.ve-list > li');
  await expect(items).toHaveCount(8, { timeout: 30000 });
  await expect.poll(() => items.last().evaluate(el => el.parentElement.style.getPropertyValue('--ve-pdf-size'))).not.toBe('');
  const listPage = sheet.locator('.ve-pdf-page').first();
  await listPage.evaluate(el => el.scrollIntoView({ block: 'start' }));
  const listBox = await listPage.boundingBox();
  const listWords = await manuscripts.words('paper', listBuild.key, 0);
  const atWord = (word, fraction = 0.5, box = listBox, pdf = listWords) => {
    const [, x, y, size, width] = word;
    return [box.x + (x + width * fraction) * box.width / pdf.width,
      box.y + (y - size / 3) * box.height / pdf.height];
  };
  const listWord = label => listWords.words.find(w => w[0] === label);
  const left = atWord(listWord('shorter.'), 0.01);
  const right = atWord(listWord('your'), 0.99);
  const middle = listBox.x + listBox.width / 2;
  assert.ok(left[0] < middle && right[0] > middle);
  const startItem = atWord(listWord('roughly'), 0.01);
  const endItem = atWord(listWord('correction'), 0.99);
  const excerpt = 'roughly 4–6 sentences. Gross violations will require correction';
  const selected = () => page.evaluate(() => getSelection().toString());
  for (const [a, b] of [[startItem, endItem], [endItem, startItem], [left, right], [right, left]]) {
    const across = a === left || a === right;
    const expected = across ? 'shorter.\nKeep your' : excerpt;
    await page.mouse.move(...a);
    await page.mouse.down();
    try {
      await page.mouse.move(...b, { steps: 8 });
      await expect.poll(selected).toBe(expected);
      if (!across) {
        await expect.poll(() => sheet.locator('.ve-highlight').evaluateAll((marks, x) =>
          marks.length > 1 && marks.every(mark => mark.getBoundingClientRect().left > x), middle)).toBe(true);
        await shot('list-selection');
      }
    } finally { await page.mouse.up(); }
    assert.equal(await selected(), expected);
  }
  await page.mouse.click(...startItem);
  await page.keyboard.down('Shift');
  await page.mouse.click(...endItem);
  await page.keyboard.up('Shift');
  assert.equal(await selected(), excerpt);
  await page.mouse.dblclick(...atWord(listWord('Second')));
  assert.equal(await selected(), 'Second');
  // "rather" contains the same letters. Two later occurrences share a
  // line, so checking just the highlighted line cannot detect a stale mark.
  const after = listWords.words.findIndex(w => w[0] === 'Using');
  const repeated = listWords.words.slice(after).filter(w => w[0] === 'the');
  assert.equal(repeated.length, 3);
  const focusWord = page.locator('.tex-source-pane .cm-source-focus .cm-source-word');
  for (const [i, prefix] of ['results. This program avoids ', 'advanced features in ', 'advanced features in the \\texttt{microtype} package. Check '].entries()) {
    await page.mouse.dblclick(...atWord(repeated[i]));
    assert.equal(await selected(), 'the');
    await expect(focusWord).toHaveText('the');
    await expect.poll(() => focusWord.evaluate(mark => {
      const range = document.createRange();
      range.selectNodeContents(mark.closest('.cm-line'));
      range.setEndBefore(mark);
      return range.toString();
    })).toBe(prefix);
    if (i === 1) await shot('list-source-word');
  }
  await page.mouse.dblclick(...atWord(listWord('abstract')));
  await expect(focusWord).toHaveText('abstract');
  await page.keyboard.press('Control+b');
  await expect(items.last().locator('strong')).toHaveText('abstract');
  const listDraft = await draft();
  await page.keyboard.press('Control+s');
  await expect.poll(() => fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toContain('\\textbf{abstract}');
  await matchesSaved(listDraft);

  // The last lines contain just "margins." and the continuation of "pack-".
  const shortSource = String.raw`\documentclass{article}
\usepackage{times}
\setlength{\textwidth}{234pt}
\setlength{\parindent}{0pt}
\setlength{\parskip}{6pt}
\begin{document}
The text of the paper should be formatted in two columns, with an overall width of 6.75 inches, height of 9.0 inches, and 0.25 inches between the columns. The left margin should be 0.75 inches and the top margin 1.0 inch (2.54 cm). The right and bottom margins will depend on whether you print on US letter or A4 paper, but all final versions must be produced for US letter size. Do not write anything in any of the blank areas surrounding the page or in the margins.

The paper body should be set in 10 point type with a vertical spacing of 11 points. Please use Times typeface throughout the text.

Using \texttt{pdflatex} rather than \texttt{latex}, often gives better
results. This program avoids the Type-3 font problem, and supports more advanced features in the \texttt{microtype} package.
\end{document}
`;
  write('main.tex', shortSource);
  await manuscripts.refresh('paper', root);
  const shortBuild = await settle();
  await page.goto(origin);
  await page.getByRole('button', { name: 'Visual editor', exact: true }).click();
  await expect.poll(() => sheet.locator('.ve-paragraph').last().evaluate(el => el.style.getPropertyValue('--ve-pdf-size'))).not.toBe('');
  await listPage.evaluate(el => el.scrollIntoView({ block: 'start' }));
  const shortBox = await listPage.boundingBox();
  const shortWords = await manuscripts.words('paper', shortBuild.key, 0);
  const shortPoint = (label, fraction = .5) =>
    atWord(shortWords.words.find(w => w[0] === label), fraction, shortBox, shortWords);
  for (const label of ['margins.', 'pack-', 'age.']) {
    await page.mouse.dblclick(...shortPoint(label));
    await expect(focusWord).toHaveText(label === 'margins.' ? 'margins' : 'package');
    assert.equal(await selected(), label === 'margins.' ? label : 'package.');
    await expect(sheet.locator('.ve-highlight')).toHaveCount(label === 'margins.' ? 1 : 2);
  }

  for (const [a, b] of [['surrounding', 'body'], ['Using', 'age.']]) {
    await page.mouse.move(...shortPoint(a, .01));
    await page.mouse.down();
    await page.mouse.move(...shortPoint(b, .99), { steps: 12 });
    await page.mouse.up();
    if (a === 'Using') {
      assert.match(await selected(), /^Using .*microtype package\.$/s);
    } else {
      assert.equal(await selected(), 'surrounding the page or in the margins.The paper body');
    }
    const tail = shortPoint(a === 'Using' ? 'age.' : 'margins.');
    await expect.poll(() => sheet.locator('.ve-highlight').evaluateAll((marks, [x, y]) =>
      marks.some(mark => {
        const r = mark.getBoundingClientRect();
        return r.left <= x && x <= r.right && r.top <= y && y <= r.bottom;
      }), tail)).toBe(true);
    await shot('short-' + a);
  }

  // Small pages let both ends of a real cross-page drag stay in view.
  // Sweep adjacent lines without resetting the previous selection to catch
  // native moves of selected text under the transparent HTML layer.
  async function sweepSelections(source, name, count, ranges, anchors) {
    write('main.tex', source);
    await manuscripts.refresh('paper', root);
    const build = await settle();
    await page.goto(origin);
    await expect(page.locator('.pdf-view .textLayer span').first()).toBeVisible({ timeout: 30000 });
    await page.getByRole('button', { name: 'Visual editor', exact: true }).click();
    await expect(sheet).toHaveAttribute('data-build', build.key, { timeout: 30000 });
    await expect.poll(() => sheet.locator('.ve-paragraph').last().evaluate(el => el.style.getPropertyValue('--ve-pdf-size'))).not.toBe('');
    const pages = sheet.locator('.ve-pdf-page');
    await expect(pages).toHaveCount(2);
    await pages.first().evaluate(el => el.scrollIntoView({ block: 'start' }));
    const lines = [];
    for (let p = 0; p < 2; p++) {
      const box = await pages.nth(p).boundingBox(), pdf = await manuscripts.words('paper', build.key, p);
      let line = [];
      for (const word of pdf.words) {
        const inset = Math.min(.025, .5 / word[4]);
        const point = f => atWord(word, f, box, pdf);
        line.push({ value: word[0], start: point(inset), end: point(1 - inset), center: point(.5) });
        if (word[5]) {
          lines.push(line);
          line = [];
        }
      }
    }
    assert.equal(lines.length, count);
    const tools = await editor.locator('.ve-toolbar-bottom').boundingBox();
    assert.ok(lines[0][0].start[1] > tools.y + tools.height, 'First line must be below the formatting toolbar');
    const normalize = s => s.normalize('NFKC').replace(/\s/g, '');
    const contents = () => sheet.locator('.ve-paragraph').allTextContents();
    const original = await contents();
    const drag = async (i, j, reverse) => {
      const target = lines.slice(i, j + 1);
      const expected = target.map(line => normalize(line.map(w => w.value).join('')).replace(/-$/, '')).join('');
      const [a, b] = [lines[i][0].start, lines[j].at(-1).end];
      const label = name + ' lines ' + (i + 1) + '-' + (j + 1) + (reverse ? ' reverse' : ' forward');
      await page.mouse.move(...(reverse ? b : a));
      await page.mouse.down();
      try {
        await page.mouse.move(...(reverse ? a : b), { steps: 6 });
        await expect.poll(async () => normalize(await selected()), { message: label }).toBe(expected);
      } finally { await page.mouse.up(); }
      assert.equal(normalize(await selected()), expected, label);
      await expect.poll(() => sheet.locator('.ve-highlight').evaluateAll((marks, points) => {
        const boxes = marks.map(m => m.getBoundingClientRect());
        return points.every(([x, y]) => boxes.some(r => r.left <= x && x <= r.right && r.top <= y && y <= r.bottom));
      }, target.flat().map(w => w.center)), { message: label }).toBe(true);
    };
    for (const reverse of [false, true]) {
      await page.evaluate(() => getSelection().removeAllRanges());
      for (let i = 0; i < count; i++) await drag(i, i, reverse);
      for (const [i, j] of ranges) {
        await page.evaluate(() => getSelection().removeAllRanges());
        await drag(i, j, reverse);
      }
    }
    await shot('sweep-' + name);
    assert.deepEqual(await contents(), original);
    for (const [label, expected] of anchors) {
      await page.evaluate(() => getSelection().removeAllRanges());
      await page.mouse.dblclick(...lines.flat().find(w => w.value === label).center);
      await expect(focusWord).toHaveText(expected);
    }
    assert.equal(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), source);
    console.log(name, count, 'lines and', ranges.length, 'ranges passed in both directions');
  }
  const splitEnglish = shortSource.replace('{article}', '[twocolumn]{article}').replace('\\setlength{\\textwidth}{234pt}', String.raw`\usepackage[paperwidth=540pt,paperheight=130pt,top=20pt,textheight=62pt,textwidth=488pt]{geometry}
\setlength{\columnsep}{20pt}
\pagestyle{empty}
\widowpenalty=10000`);
  const splitChinese = String.raw`\documentclass[twocolumn,fontset=fandol]{ctexart}
\usepackage[paperwidth=540pt,paperheight=170pt,top=20pt,textheight=100pt,textwidth=488pt]{geometry}
\setlength{\columnsep}{20pt}
\setlength{\parindent}{0pt}
\pagestyle{empty}
\begin{document}
第一段开头。今天一起验证中文跨栏跨页的编辑定位。

第二段包含中文和 English 文字。${Array.from({ length: 16 }, (_, i) => '接下来检查第' + (i + 1) + '句，拖选应该与实际文字完全一致。').join('')}

最后一段结束。
\end{document}
`;
  // Leave both ends of the drag visible below the fixed format bar, even
  // with the small top margin on these two unusually short pages.
  await page.setViewportSize({ width: 2560, height: 1200 });
  await sweepSelections(splitEnglish, 'english', 16, [[0, 8], [0, 11], [9, 11], [9, 15], [12, 15], [0, 15]],
    [['margins.', 'margins'], ['body', 'body'], ['age.', 'package']]);
  await sweepSelections(splitChinese, 'chinese', 21, [[0, 1], [2, 19], [11, 12], [9, 15], [0, 20]],
    [['English', 'English'], ['10', '10']]);
  await page.setViewportSize({ width: 1600, height: 900 });

  // The statement numbers and symbols come from TeX. Captions and theorem
  // bodies stay editable without adding generated labels to their saved text.
  const statementSource = String.raw`\documentclass{article}
\usepackage{graphicx,amsthm}
\newtheorem{definition}{Definition}
\newtheorem{lemma}{Lemma}
\begin{document}
\begin{figure}[ht]
\centering
\includegraphics[width=60pt]{figures/plot}
\caption{Historical locations of samples.}
\end{figure}
\begin{table}[ht]
\caption{Classification accuracies for the sample.}
\centering
\begin{tabular}{ll}
A & B \\
C & D \\
\end{tabular}
\end{table}
Preceding paragraph.
\begin{definition}
A function $f:X \to Y$ is injective.
\end{definition}
\begin{lemma}
Every such mapping is unique.
\end{lemma}
\end{document}
`;
  write('main.tex', statementSource);
  await manuscripts.refresh('paper', root);
  const statementBuild = await settle();
  await page.goto(origin);
  await page.getByRole('button', { name: 'Visual editor', exact: true }).click();
  await expect(sheet.locator('.ve-statement')).toHaveCount(2, { timeout: 30000 });
  await expect(sheet.locator('.ve-statement').first()).toHaveAttribute('contenteditable', 'true');
  await expect(sheet.locator('.ve-statement').first()).toHaveAttribute('data-printed-prefix', /Definition/);
  await expect(sheet.locator('[data-printed-caption]')).toHaveCount(2);
  const statementWords = await manuscripts.words('paper', statementBuild.key, 0);
  const statementWord = text => statementWords.words.find(word => word[0] === text);
  const statementIndex = text => statementWords.words.findIndex(word => word[0] === text);
  const scrollToStatementWord = word => listPage.evaluate((el, y) => {
    const canvas = el.closest('.ve-canvas'), box = el.getBoundingClientRect();
    canvas.scrollTop += box.top + y * box.height - canvas.getBoundingClientRect().top - 100;
  }, word[2] / statementWords.height);
  const selectStatementWords = async (words, reverse = false) => {
    await scrollToStatementWord(words[0]);
    const box = await listPage.boundingBox();
    const from = atWord(reverse ? words.at(-1) : words[0], reverse ? .99 : .01, box, statementWords);
    const to = atWord(reverse ? words[0] : words.at(-1), reverse ? .01 : .99, box, statementWords);
    await page.evaluate(() => getSelection().removeAllRanges());
    await page.mouse.move(...from);
    await page.mouse.down();
    try { await page.mouse.move(...to, { steps: 8 }); } finally { await page.mouse.up(); }
  };
  const selectionInStatement = () => page.evaluate(() => {
    const selection = getSelection();
    const node = selection.anchorNode instanceof Element ? selection.anchorNode : selection.anchorNode?.parentElement;
    return { text: selection.toString().replace(/\s/g, ''), inStatement: !!node?.closest('.ve-statement') };
  });
  for (const [label, firstWord, lastWord] of [
    [null, 'Historical', 'samples.'],
    [null, 'Classification', 'sample.'],
    ['Definition', 'A', 'injective.'],
    ['Lemma', 'Every', 'unique.'],
  ]) {
    const first = label ? statementWords.words.findIndex((word, index) => index > statementIndex(label) && word[0] === firstWord) : statementIndex(firstWord);
    const last = statementWords.words.findIndex((word, index) => index > first && word[0] === lastWord);
    assert.ok(first >= 0 && last > first, `${firstWord}..${lastWord}`);
    const words = statementWords.words.slice(first, last + 1);
    for (const reverse of [false, true]) {
      await selectStatementWords(words, reverse);
      if (label) {
        await expect.poll(async () => {
          const state = await selectionInStatement();
          return state.inStatement && (state.text.includes('injective.') || state.text.includes('Everysuchmappingisunique.'));
        }).toBe(true);
      } else {
        await expect.poll(async () => (await selected()).replace(/\s/g, '')).toBe(words.map(word => word[0]).join(''));
      }
      await expect(sheet.locator('.ve-highlight')).toHaveCount(words.length);
    }
  }
  await shot('statement-selection');
  assert.equal(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), statementSource);

  const reopenStatement = async () => {
    await page.goto(origin);
    await page.getByRole('button', { name: 'Visual editor', exact: true }).click();
    await expect(sheet).toHaveAttribute('data-build', statementBuild.key, { timeout: 30000 });
    await expect(sheet.locator('.ve-statement')).toHaveCount(2, { timeout: 30000 });
    await expect(sheet.locator('.ve-statement').first()).toHaveAttribute('data-printed-prefix', /Definition/);
    await expect(sheet.locator('[data-printed-caption]')).toHaveCount(2);
  };
  const formatButton = name => editor.getByRole('button', { name, exact: true }).first();
  const pickFormatColour = async (button, dialogName, colour) => {
    await formatButton(button).click();
    const palette = editor.getByRole('dialog', { name: dialogName, exact: true });
    await palette.getByRole('group', { name: 'Standard colors', exact: true }).getByRole('button', { name: colour, exact: true }).click();
  };
  // Figure captions must keep the formatting row visible and format in place.
  await reopenStatement();
  await selectStatementWords(statementWords.words.slice(statementIndex('Historical'), statementIndex('samples.') + 1));
  await expect.poll(selected).toBe('Historical locations of samples.');
  await expect(formatButton('Bold')).toBeVisible();
  await formatButton('Bold').click();
  await expect(sheet.locator('.ve-figure-caption strong')).toHaveText('Historical locations of samples.');
  await pickFormatColour('Text color', 'Text color', '#C00000');
  await expect(sheet.locator('.ve-figure-caption [data-color="#C00000"]')).toHaveText('Historical locations of samples.');
  await shot('caption-format');

  // Table captions format and serialize the same way.
  await reopenStatement();
  await selectStatementWords(statementWords.words.slice(statementIndex('Classification'), statementIndex('sample.') + 1));
  await expect.poll(selected).toBe('Classification accuracies for the sample.');
  await pickFormatColour('Shading', 'Text shading', '#FFFF00');
  await expect(sheet.locator('.ve-table-caption [data-bg="#FFFF00"]')).toHaveText('Classification accuracies for the sample.');

  // Every inline text command applies inside an editable theorem body.
  const plainStart = statementWords.words.findIndex((word, index) => index > statementIndex('Definition') && word[0] === 'is');
  const plainWords = statementWords.words.slice(plainStart, statementIndex('injective.') + 1);
  for (const [command, selector] of [['Bold', 'strong'], ['Italic', 'em'], ['Underline', 'u'], ['Text color', '[data-color="#C00000"]'], ['Shading', '[data-bg="#FFFF00"]']]) {
    await reopenStatement();
    await selectStatementWords(plainWords);
    if (command === 'Text color') await pickFormatColour('Text color', 'Text color', '#C00000');
    else if (command === 'Shading') await pickFormatColour('Shading', 'Text shading', '#FFFF00');
    else await formatButton(command).click();
    const statement = sheet.locator('.ve-statement').first();
    await expect(statement.locator(selector)).toHaveText('is injective.');
  }

  // Selecting through math keeps the DOM selection in the statement and wraps
  // the complete formulas instead of corrupting their inner KaTeX markup.
  await reopenStatement();
  const mathStart = statementWords.words.findIndex((word, index) => index > statementIndex('Definition') && word[0] === 'A');
  const mathWords = statementWords.words.slice(mathStart, statementIndex('injective.') + 1);
  await selectStatementWords(mathWords);
  await expect.poll(async () => (await selectionInStatement()).inStatement).toBe(true);
  await formatButton('Bold').click();
  await expect(sheet.locator('.ve-statement').first().locator('strong')).toContainText('A function');
  await expect(sheet.locator('.ve-statement').first().locator('strong .ve-math-inline')).toHaveCount(1);
  await shot('statement-format');
  await draft();

  // Clicking statement and caption words locates the exact TeX word.
  await reopenStatement();
  const statementFocus = page.locator('.tex-source-pane .cm-source-focus .cm-source-word');
  await scrollToStatementWord(statementWord('function'));
  const functionBox = await listPage.boundingBox();
  await page.mouse.dblclick(...atWord(statementWord('function'), .5, functionBox, statementWords));
  await expect(statementFocus).toHaveText('function');
  await scrollToStatementWord(statementWord('Classification'));
  const captionBox = await listPage.boundingBox();
  await page.mouse.dblclick(...atWord(statementWord('Classification'), .5, captionBox, statementWords));
  await expect(statementFocus).toHaveText('Classification');

  // Enter on a selected figure creates an editable paragraph after it.
  await reopenStatement();
  const statementFigureFrame = sheet.locator('.ve-figure-frame').first();
  await statementFigureFrame.click({ position: { x: 4, y: 4 } });
  await page.keyboard.press('Enter');
  const afterFigure = sheet.locator('.ve-figure + .ve-paragraph');
  await expect(afterFigure).toHaveCount(1);
  await page.keyboard.type('After figure');
  await expect(afterFigure).toContainText('After figure');
  assert.equal(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), statementSource);

  // A raw block following a table can have a SyncTeX box over the cells.
  // The second table has only one column, so a covered row has no other ink.
  {
    await page.goto('about:blank');
    const sample = String.raw`\documentclass[twocolumn]{article}
\usepackage{graphicx,multirow,xcolor,colortbl}
\begin{document}
\section{Introduction}
The quick brown fox jumps over the lazy dog. A rolling bearing with $x^2$.
\begin{tabular}{cc}
Heat & Loss\\
1 & 2
\end{tabular}
\includegraphics[width=1cm]{figures/plot}
\clearpage
\section{Paragraphs}
First paragraph.

Remove me.

Following paragraph.

\begin{table}[ht]
\begin{tabular}{c}
Alpha \\
\cellcolor[HTML]{ED7D31} \textbf{Beta} \\
Gamma \\
\end{tabular}
\end{table}
\end{document}
`;
    write('main.tex', sample);
    await manuscripts.refresh('paper', root);
    await settle();
    const openEditor = async () => {
      await page.goto(origin);
      await expect(page.locator('.pdf-view .textLayer span', { hasText: 'quick' }).first()).toBeVisible({ timeout: 30000 });
      await page.getByRole('button', { name: 'Visual editor', exact: true }).click();
      await expect(sheet.locator('.ve-table-block').last()).toHaveAttribute('data-placed', 'true', { timeout: 30000 });
    };
    await openEditor();
    const first = sheet.locator('td').first(), column = sheet.locator('.ve-table').last().locator('td');
    await first.dblclick();
    const input = editor.getByRole('textbox', { name: 'Edit cell', exact: true });
    await expect(input).toHaveValue('Heat');
    await input.press('Escape');
    const remove = sheet.locator('.ve-paragraph', { hasText: 'Remove me.' });
    await remove.click();
    assert.ok(await selectText('Remove me.'));
    await page.keyboard.press('Delete');
    await page.keyboard.press('Backspace');
    await expect(remove).toHaveCount(0);
    await column.first().click();
    await column.nth(1).click({ modifiers: ['Shift'] });
    await tableTools.getByRole('button', { name: 'Merge cells', exact: true }).click();
    await expect(column).toHaveCount(2);
    const preview = await draft();
    await editor.locator('.ve-toolbar-top').getByRole('button', { name: 'Save', exact: true }).click();
    await expect.poll(() => fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toContain('First paragraph.\n\nFollowing paragraph.');
    await matchesSaved(preview);
    await openEditor();
    await expect(column).toHaveCount(2);
    await expect(column.last()).toHaveText('Gamma');
    await column.first().click();
    await tableTools.getByRole('button', { name: 'Split cell', exact: true }).click();
    await expect(column).toHaveText(['Alpha', 'Beta', 'Gamma']);
    await expect(column.nth(1)).toHaveAttribute('data-bold', 'true');
    await expect(column.nth(1)).toHaveAttribute('data-bg', '#ED7D31');
    await draft();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('group', { name: 'Manuscript view', exact: true }).getByRole('button', { name: 'PDF', exact: true }).click();
    await canvas.evaluate(el => { el.scrollTop = 0; });
    await expect.poll(async () => {
      const bar = await editor.locator('.ve-toolbar-bottom').boundingBox();
      const top = await sheet.locator('.ve-paragraph').first().boundingBox();
      return top.y >= bar.y + bar.height;
    }).toBe(true);
    await page.goto('about:blank');
    await page.setViewportSize({ width: 1600, height: 900 });
  }

  // Inline footnotes, citations, references and captions keep caret and
  // formatting commands at their generated boundaries.
  {
    await page.goto('about:blank');
    const editingSource = String.raw`\documentclass{article}
\usepackage{amsthm}
\newtheorem{definition}{Definition}
\pagestyle{empty}
\begin{document}
\section{Intro}\label{sec:intro}
See \ref{sec:intro} and \cite{knuth}. A sentence ends with a footnote\footnote{Note body here.}

\begin{definition}
A function $f:X \to Y$ is injective.
\end{definition}

\begin{table}[h]
\caption{Accuracy for the sample.}
\begin{tabular}{ll}
A & B \\
C & D \\
\end{tabular}
\end{table}
\begin{thebibliography}{1}\bibitem{knuth} Knuth. 1984.\end{thebibliography}
\end{document}
`;
    write('main.tex', editingSource);
    await manuscripts.refresh('paper', root);
    const editingBuild = await settle();
    const editingWords = await manuscripts.words('paper', editingBuild.key, 0);
    const editWord = text => editingWords.words.find(word => word[0] === text);
    const openEditing = async () => {
      await page.goto(origin);
      await page.getByRole('button', { name: 'Visual editor', exact: true }).click();
      await expect(sheet).toHaveAttribute('data-build', editingBuild.key, { timeout: 30000 });
      await expect(sheet.locator('.ve-statement').first()).toHaveAttribute('data-printed-prefix', /Definition/);
      await expect(sheet.locator('[data-printed-caption]')).toHaveCount(1);
      await listPage.evaluate(el => el.scrollIntoView({ block: 'start' }));
      return listPage.boundingBox();
    };
    const editPoint = (box, word, fraction) => atWord(word, fraction, box, editingWords);
    const dragEditWord = async word => {
      const box = await listPage.boundingBox();
      const a = editPoint(box, word, .01), b = editPoint(box, word, .99);
      await page.evaluate(() => getSelection().removeAllRanges());
      await page.mouse.move(...a);
      await page.mouse.down();
      await page.mouse.move(...b, { steps: 6 });
      await page.mouse.up();
      await page.waitForTimeout(120);
      return selected();
    };

    await openEditing();
    assert.equal(await dragEditWord(editWord('[1].')), '[1].');
    await expect(formatButton('Bold')).toBeVisible();
    await formatButton('Bold').click();
    await expect(sheet.locator('.ve-paragraph strong .ve-ref-inline')).toHaveText('[1]');
    await draft();

    await openEditing();
    const refWord = editingWords.words.find((word, index) => index > editingWords.words.findIndex(w => w[0] === 'See') && word[0] === '1');
    assert.ok(refWord);
    const refBox = await listPage.boundingBox();
    await page.mouse.dblclick(...editPoint(refBox, refWord, .5));
    await expect(page.locator('.tex-source-pane .cm-source-focus .cm-source-word')).toHaveText('\\ref{sec:intro}');
    assert.equal(await dragEditWord(refWord), '1');
    await formatButton('Italic').click();
    await expect(sheet.locator('.ve-paragraph em .ve-ref-inline')).toHaveText('1');

    await openEditing();
    const caretBox = await listPage.boundingBox();
    await page.mouse.click(...editPoint(caretBox, refWord, .999));
    await page.keyboard.type('ZZ');
    const refParagraph = sheet.locator('.ve-paragraph', { hasText: 'See' });
    await expect.poll(() => refParagraph.evaluate(el => el.innerHTML)).toContain('</span>ZZ and');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Backspace');
    await expect.poll(() => refParagraph.evaluate(el => el.innerHTML)).not.toContain('</span>ZZ and');

    await openEditing();
    const footnoteWord = editingWords.words.find(word => /^footnote1?$/.test(word[0]));
    assert.ok(footnoteWord, 'footnote marker word');
    const fnBox = await listPage.boundingBox();
    await page.mouse.click(...editPoint(fnBox, footnoteWord, .98));
    await expect.poll(selected).toBe('');
    await page.keyboard.type('ZZ');
    const footParagraph = sheet.locator('.ve-paragraph', { hasText: 'A sentence ends' });
    await expect(footParagraph).toContainText('Note body here.');
    assert.match(await footParagraph.evaluate(el => el.innerHTML), /<\/sup>ZZ$/);
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Backspace');
    await expect.poll(() => footParagraph.evaluate(el => el.innerHTML)).not.toMatch(/<\/sup>ZZ/);

    await openEditing();
    const captionWord = editWord('sample.');
    const capBox = await listPage.boundingBox();
    await page.mouse.click(...editPoint(capBox, captionWord, .999));
    await page.keyboard.press('Enter');
    const afterCaption = sheet.locator('.ve-table-block + .ve-paragraph');
    await expect(afterCaption).toHaveCount(1);
    await page.keyboard.type('After table');
    await expect(afterCaption).toContainText('After table');
  }

  // Selection must work even for unknown environments and with no SyncTeX.
  const detachedSource = String.raw`\documentclass{article}
\newenvironment{customnote}{\par\noindent\textbf{Observation.} }{\par}
\pagestyle{empty}
\begin{document}
First editable sentence.

\begin{customnote}
Unmapped words remain selectable.
\end{customnote}

Another editable sentence.
\newpage
Second page closes here.
\end{document}
`;
  write('main.tex', detachedSource);
  await manuscripts.refresh('paper', root);
  const detachedBuild = await settle();
  for (const withoutMap of [false, true]) {
    let releaseWords;
    const gate = new Promise(resolve => { releaseWords = resolve; });
    if (withoutMap) await page.route('**/manuscript/words?*', async route => {
      if (route.request().url().includes('stops=1')) await gate;
      await route.continue();
    });
    if (withoutMap) await page.route('**/manuscript/source/place?*', route => route.fulfill({ json: { place: null } }));
    await page.goto(origin);
    await page.getByRole('button', { name: 'Visual editor', exact: true }).click();
    await expect(sheet).toHaveAttribute('data-build', detachedBuild.key, { timeout: 30000 });
    const pdfPages = sheet.locator('.ve-pdf-page');
    await pdfPages.first().evaluate(e => e.scrollIntoView({ block: 'start' }));
    if (withoutMap) await expect(sheet.locator('.ve-block[data-placed=true]')).toHaveCount(0);
    const pdf = await manuscripts.words('paper', detachedBuild.key, 0);
    const box = await pdfPages.first().boundingBox();
    const hit = (word, f) => atWord(pdf.words.find(w => w[0] === word), f, box, pdf);
    const a = hit('Unmapped', .01), b = hit('selectable.', .99);
    if (withoutMap) {
      await page.mouse.move(...a);
      await page.mouse.down();
      await page.mouse.move(...b, { steps: 4 });
      await page.mouse.up();
      const source = page.locator('.tex-source-pane .cm-content').first();
      await source.click();
      releaseWords();
      await page.waitForTimeout(250);
      await expect(source).toBeFocused();
    }
    for (const [from, to] of [[a, b], [b, a]]) {
      await page.evaluate(() => getSelection().removeAllRanges());
      await page.mouse.move(...from);
      await page.mouse.down();
      try { await page.mouse.move(...to, { steps: 6 }); } finally { await page.mouse.up(); }
      await expect.poll(selected).toBe('Unmapped words remain selectable.');
      await expect(sheet.locator('.ve-highlight')).toHaveCount(4);
    }
    await page.evaluate(() => getSelection().removeAllRanges());
    await page.mouse.dblclick(...hit('remain', .5));
    await expect.poll(selected).toBe('remain');
    await shot('independent-' + withoutMap);
    if (withoutMap) {
      await page.waitForTimeout(150); // Allow a spurious debounced source lookup to surface.
      await expect(page.locator('.tex-source-pane .cm-source-word')).toHaveCount(0);
    }
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    await page.keyboard.press('Control+c');
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'remain');
    const beforeText = await sheet.locator('.ve-block').allTextContents();
    await page.keyboard.press('Backspace');
    assert.deepEqual(await sheet.locator('.ve-block').allTextContents(), beforeText);
    await page.evaluate(() => getSelection().removeAllRanges());
    await page.mouse.move(...hit('First', .01));
    await page.mouse.down();
    try {
      await page.mouse.move(...hit('Another', .99), { steps: 8 });
    } finally { await page.mouse.up(); }
    const normalized = async () => (await selected()).replace(/\s/g, '');
    await expect.poll(normalized).toBe('Firsteditablesentence.Observation.Unmappedwordsremainselectable.Another');
    await page.evaluate(() => getSelection().removeAllRanges());
    await page.mouse.move(...hit('Another', .01));
    await page.mouse.down();
    try {
      await pdfPages.nth(1).evaluate(e => e.scrollIntoView({ block: 'start' }));
      const next = await manuscripts.words('paper', detachedBuild.key, 1);
      const last = atWord(next.words.at(-1), .99, await pdfPages.nth(1).boundingBox(), next);
      await page.mouse.move(...last, { steps: 6 });
    } finally { await page.mouse.up(); }
    await expect.poll(normalized).toBe('Anothereditablesentence.Secondpagecloseshere.');
    if (!withoutMap) {
      await pdfPages.first().evaluate(e => e.scrollIntoView({ block: 'start' }));
      await page.evaluate(() => getSelection().removeAllRanges());
      await page.mouse.move(...hit('editable', .01));
      await page.mouse.down();
      await page.mouse.move(...hit('editable', .99), { steps: 5 });
      await page.mouse.up();
      await expect.poll(selected).toBe('editable');
      assert.ok(await sheet.evaluate(e => e.contains(getSelection().anchorNode)));
      await page.keyboard.press('Control+b');
      await expect(sheet.locator('.ve-paragraph strong')).toHaveText('editable');
      await page.keyboard.press('Control+z');
      await expect(sheet.locator('.ve-paragraph strong')).toHaveCount(0);
      await page.keyboard.press('Control+y');
      await expect(sheet.locator('.ve-paragraph strong')).toHaveText('editable');
      await page.mouse.dblclick(...hit('remain', .5));
      await expect.poll(selected).toBe('remain');
      await page.keyboard.press('Control+s');
      await expect.poll(() => fs.readFileSync(path.join(root, 'main.tex'), 'utf8')).toContain('\\textbf{editable}');
      await settle();
      await page.goto('about:blank');
      write('main.tex', detachedSource);
      await manuscripts.refresh('paper', root);
      await settle();
    }
    assert.equal(fs.readFileSync(path.join(root, 'main.tex'), 'utf8'), detachedSource);
  }

  assert.deepEqual(errors, []);
  console.log('Visual editor check passed.');
} catch (error) {
  await shot('failure').catch(() => {});
  throw error;
} finally {
  await browser?.close(); await server?.close(); await reviewServer?.close(); await engine?.close();
  await manuscripts.stop(); updates?.close(); workspace?.close(); store?.close(); fs.rmSync(temp, { recursive: true, force: true });
}
