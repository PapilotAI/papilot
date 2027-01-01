import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { PDFDocument, StandardFonts, concatTransformationMatrix, degrees, drawObject, popGraphicsState, pushGraphicsState, rgb } from 'pdf-lib';
import { chromium, expect } from './playwright.mjs';
import { readyRequirements } from './required-tools-fixture.mjs';

// The paper report is a fixture. All reading note actions, the SQLite store,
// PDF inspection and the exported file use the real local library.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-reader-'));
process.env.PAPILOT_DATA = data;
const { Library } = await import('../src/server/library.ts');
const { registerLibraryNoteRoutes } = await import('../src/server/library-notes.ts');
const { extractPdfAnnotations } = await import('../src/server/annotated-pdf.ts');
const server = Fastify({ forceCloseConnections: true });
const library = new Library(data, { findZotero: () => null, snapshots: { run: async () => { throw new Error('unused'); } } });
const title = 'Calibrating Retrieval under Domain Shift', quote = 'Sampling reduced calibration error.';
const input = { key: 'shift', id: 'refs.bib#shift', type: 'article', fields: { title, doi: '10.1000/shift', author: 'Alex Reed', year: '2025' } };
const [workId] = library.works.ingest([input]);
const doc = await PDFDocument.create();
const roman = await doc.embedFont(StandardFonts.TimesRoman), bold = await doc.embedFont(StandardFonts.TimesRomanBold);
const first = doc.addPage([600, 800]);
const text = (s, x, y, size = 12, font = roman) => first.drawText(s, { x, y, size, font });
text(title, 54, 728, 23, bold);
text('Alex Reed', 54, 700, 14);
text('1   Calibration with limited labels', 54, 645, 15, bold);
text('2   Transfer to rare queries', 318, 645, 15, bold);
const lines = ['We hold the ranker fixed and vary the number', 'of target judgments. Each run uses a fresh sample', 'of queries and documents. We report the mean', 'across five independent draws.', '', quote,
  'Most of the improvement was near the decision', 'threshold. Figure 1 shows the average error for', 'a fixed budget of 200 labels.'];
const right = ['We next restricted the evaluation to queries seen', 'fewer than three times in the training set.', 'The stratified method improved average error,', 'but the variance remained large.', '', 'The target collection changed while the ranker', 'stayed fixed. We evaluated all strategies using', 'the same held-out sample of queries.', 'Table 1 reports the standard error.'];
lines.forEach((line, i) => { text(line, 54, 619 - i * 17); text(right[i], 318, 619 - i * 17); });
for (const [i, height] of [25, 32, 48, 63, 88, 96].entries()) first.drawRectangle({ x: 60 + i * 36, y: 316, width: 26, height, color: rgb(.4,.43,.48) });
text('Figure 1. Error under a fixed sampling budget.', 54, 294, 11);
text('Table 1. Standard error by sampling strategy.', 318, 416, 11);
for (const y of [400, 377, 312]) first.drawLine({ start: { x: 318, y }, end: { x: 540, y }, thickness: 0.6 });
['Strategy', 'Uniform', 'Uncertainty', 'Stratified'].forEach((name, i) => { text(name, 325, 385 - 20*i); text(['200 labels','0.104','0.071','0.049'][i], 465, 385 - 20*i); });
const rotated = doc.addPage([600, 800]);
rotated.setCropBox(20, 30, 560, 720);
rotated.setRotation(degrees(90));
rotated.drawText('Rotated results', { x: 130, y: 86, rotate: degrees(90), size: 20, font: bold });
const scan = doc.addPage([600, 800]);
// An image-only page, with no OCR or text layer.
const pixels = Uint8Array.from({ length: 366 * 180 }, (_, i) => {
  const x = i % 366, y = Math.floor(i / 366);
  return !x || x === 365 || !y || y === 179 || Math.hypot(x - 118, y - 90) < 60 ? 98 : 255;
});
const image = scan.node.newXObject('Scan', doc.context.register(doc.context.flateStream(pixels, {
  Type: 'XObject', Subtype: 'Image', Width: 366, Height: 180, ColorSpace: 'DeviceGray', BitsPerComponent: 8,
})));
scan.pushOperators(pushGraphicsState(), concatTransformationMatrix(366, 0, 0, 180, 102, 540), drawObject(image), popGraphicsState());
const bytes = Buffer.from(await doc.save());
const { hash } = await library.add(bytes, [input], input.id);
const report = {
  bibs: ['refs.bib'], absent: [], missing: [], duplicates: [], similar: [], all_cited: false, checks: {}, pending: 0, confirmed: {}, uncited: 0, suggestions: [],
  entries: [{ ...input, fields: Object.entries(input.fields).map(([name, value]) => ({ name, value })), file: 'refs.bib', lines: [1, 5], cited: [{ file: 'main.tex', line: 3, section: '1 Introduction' }] }],
  library: { pending: 0, entries: { [input.id]: { workId, pdf: { hash, source: 'author', pages: 3, text: 'ready' }, find: null, landing: null } } },
  citations: [{ id: 's1', keys: ['shift'], file: 'main.tex', line: 3, section: '1 Introduction', sentence: 'The method improves average error [shift].',
    findings: { shift: { verdict: 'supported', note: 'Reported in the study.', evidence: [{ quote, page: 1, marks: [{ page: 1, rect: [0.09, 0.319, 0.37, 0.336] }] }], pdf: hash, checkedAt: 1 } } }],
};
const state = { version: '0.18.0', csrf: 'fixture', projects: [{ id: 'paper', name: 'Search under shift', path: '/papers/fixture', createdAt: 1 }],
  tasks: [], requests: [], runtime: { connected: true, authenticated: false, account: null, error: null, models: [] } };
const git = { branch: 'main', upstream: null, ahead: 0, behind: 0, files: [], head: null };
const errors = [], mutations = [], ids = [];
let failSave = true, failList = false;
// Match the app's JSON error shape instead of Fastify's generic status label.
server.setErrorHandler((error, _request, reply) => reply.code(error.statusCode || 400).send({ error: error.message }));
registerLibraryNoteRoutes(server, () => library);
await server.register(staticFiles, { root: path.resolve('dist') });
const origin = await server.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const shots = process.env.PAPILOT_INTERFACE_SHOTS || 'test-results';
fs.mkdirSync(shots, { recursive: true });
async function run(phone) {
  const page = await browser.newPage({ locale: 'en-US', viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 }, hasTouch: phone, isMobile: phone, colorScheme: 'light' });
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(20000);
  await page.addInitScript(() => { localStorage.setItem('papilot:project', 'paper'); localStorage.setItem('papilot:language', 'en'); });
  await page.route('**/api/**', async route => {
    const request = route.request(), url = new URL(request.url()), pathname = url.pathname, json = value => route.fulfill({ json: value });
    const work = '/api/library/works/' + workId;
    if (pathname === '/api/library/works') {
      const record = library.works.get(workId, { papers: new Map(), cited: new Map(), unavailable: [] });
      return json({ works: [{ ...record, citedBy: [{ ...state.projects[0], keys: ['shift'] }] }], total: 1, unavailable: [], nextCursor: null });
    }
    if (pathname === '/api/library/collections') return json({ collections: [] });
    if (pathname === work + '/read' && request.method() === 'POST') return json({});
    if (pathname === work) return json(library.works.get(workId, { papers: new Map(), cited: new Map(), unavailable: [] }));
    if (pathname === work + '/pdfs/' + report.library.entries[input.id].pdf.hash) {
      return route.fulfill({ contentType: 'application/pdf', body: fs.readFileSync(library.file(report.library.entries[input.id].pdf.hash)) });
    }
    if (pathname.startsWith(work + '/')) {
      if (pathname.endsWith('/notes') && request.method() === 'POST') {
        ids.push(url.searchParams.get('requestId'));
        if (failSave) {
          failSave = false;
          // The first response was lost after commit. A retry must not duplicate the note.
          assert.ok((await route.fetch()).ok());
          return route.fulfill({ status: 503, json: { error: 'Could not save the change. Check the server connection and try again.' } });
        }
      }
      if (failList && request.method() === 'GET') { failList = false; return route.fulfill({ status: 503, json: { error: 'Offline' } }); }
      return route.continue();
    }
    if (request.method() !== 'GET' && /tasks|annotations|quick-notes/.test(pathname)) mutations.push(pathname);
    if (pathname.endsWith('/requirements')) return json(readyRequirements);
    if (pathname.endsWith('/state')) return json(state);
    if (pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (pathname.endsWith('/updates')) return json({ currentVersion: state.version, latestVersion: state.version, phase: 'idle' });
    if (pathname.endsWith('/skills')) return json({ skills: [] });
    if (pathname.endsWith('/git')) return json(git);
    if (pathname.endsWith('/manuscript')) return json({ git, annotations: [], build: { status: 'failed', error: 'Fixture' } });
    if (pathname.endsWith('/library')) return json(report);
    return json({});
  });
  const reader = page.locator('.library-reader'), toggle = reader.locator('.reading-toggle'), editor = reader.locator('.reading-editor');
  const field = editor.locator('textarea'), tool = name => reader.locator('.pdf-rail').getByRole('button', { name, exact: true });
  const container = reader.locator('.pdf-container'), tags = reader.locator('.note-tag');
  const button = name => reader.getByRole('button', { name, exact: true });
  const menu = async name => {
    await reader.locator('.reading-list li[data-active]').getByRole('button', { name: 'Note actions' }).click();
    await reader.getByRole(name === 'Yellow' ? 'menuitemradio' : 'menuitem', { name, exact: true }).click();
  };
  const press = element => phone ? element.tap() : element.click();
  const shot = name => page.screenshot({ path: shots + '/reading-' + name + '.png', animations: 'disabled' });
  const count = n => expect(toggle).toHaveAccessibleName('Notes (' + n + ')');
  const pageAt = n => reader.locator('.page[data-page-number="' + n + '"]');
  const go = async n => {
    const number = reader.getByLabel('Page number');
    await number.fill(String(n)); await number.press('Enter');
    await expect(pageAt(n).locator('.note-layer')).toBeInViewport();
  };
  const open = async () => {
    await page.goto(origin);
    if (phone) await page.locator('.main .sidebar-toggle:visible').first().tap();
    await press(page.locator('.sidebar .references-link'));
    // Returning to References can restore the work detail directly on a phone.
    const row = page.locator('.works-window .library-item').first();
    await expect(row).toBeAttached();
    if (await row.isVisible()) await press(row);
    await press(page.getByRole('button', { name: 'Open PDF', exact: true }));
    // The PDF remembers the last page and virtualizes offscreen overlays.
    await expect(reader.locator('.note-layer').first()).toBeVisible();
  };
  const words = pageAt(1).locator('.textLayer span');
  const restricted = async () => {
    for (const key of ['q','d','e',...'0123456789']) await page.keyboard.press(key);
    await expect(reader.locator('.stamp-wheel,.stamp-lock,.stamp-menu,.add-source,.pdf-note-attach,.note-send,.group-instruction,.rail-history')).toHaveCount(0);
    for (const name of ['Magic pen', 'Delete', 'Edit source']) await expect(tool(name)).toHaveCount(0);
  };
  try {
    await open();
    await count(phone ? 3 : 0);
    await expect(page.locator('.library-tabs')).toHaveCount(0);
    if (phone) await press(toggle); else await expect(reader.getByText('No notes yet')).toBeVisible();
    await expect(reader.locator('.library-item-pane')).toHaveCount(0);
    await press(reader.getByRole('tab', { name: 'Info' }));
    await expect(reader.locator('.item-heading')).toContainText(title);
    await press(reader.getByRole('tab', { name: 'Notes' }));
    if (phone) await press(button('Close notes'));
    if (!phone) {
      await button('Close notes').click(); await expect(toggle).toBeFocused();
      await container.focus(); await restricted();
      await container.dispatchEvent('paste');
      await container.dispatchEvent('contextmenu', { button: 2 });
      await expect(tool('Select')).toHaveAttribute('aria-pressed', 'true');
      await container.focus(); await page.keyboard.press('Control+f');
      await expect(reader.locator('.pdf-find')).toBeVisible();
      await button('Close search').click();
      await page.keyboard.press('h'); await expect(tool('Hand')).toHaveAttribute('aria-pressed', 'true');
      await page.keyboard.press('Escape');
      await shot('desktop-light');
      const sentence = words.filter({ hasText: quote }).first();
      await sentence.hover();
      const line = await sentence.boundingBox(), y = line.y + line.height / 2;
      await page.mouse.move(line.x + 6, y);
      await page.mouse.down();
      await page.mouse.move(line.x + line.width - 9, y, { steps: 12 });
      await page.mouse.up();
      assert.match(await page.evaluate(() => getSelection().toString()), /reduced calibration/);
      await expect(button('Add note')).toBeVisible();
      await restricted();
      await page.keyboard.press('t');
      await expect(field).toBeFocused();
      await field.fill('Compare with our pilot');
      await field.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
      await field.dispatchEvent('keydown', { key: 'Enter', keyCode: 229 });
      await field.press('Shift+Enter');
      assert.equal(await field.inputValue(), 'Compare with our pilot\n');
      assert.equal(ids.length, 0);
      await page.keyboard.insertText('Check the sample size.');
      await field.press('Enter');
      await expect(button('Retry')).toBeVisible();
      page.once('dialog', dialog => dialog.dismiss());
      await reader.locator('.library-reader-lead button').click();
      await expect(field).toHaveValue('Compare with our pilot\nCheck the sample size.');
      await shot('retry');
      await button('Retry').click(); await count(1);
      assert.equal(ids[0], ids[1]);
      await tags.first().click();
      // Another window edits the same note after this editor opened.
      const editElsewhere = async comment => {
        const { notes } = await (await fetch(origin + '/api/library/works/' + workId + '/notes')).json();
        library.notes.change(workId, notes[0].id, String(notes[0].updatedAt), 'edit', { comment });
      };
      await editElsewhere('Revised elsewhere.');
      await field.fill('Keep this draft.');
      await button('Save').click();
      await expect(editor.getByRole('alert')).toContainText('This note changed in another window.');
      await expect(field).toHaveValue('Keep this draft.');
      await shot('note-conflict');
      await button('Cancel').click();
      await tags.first().click();
      await expect(field).toHaveValue('Revised elsewhere.');
      await editElsewhere('A second edit.');
      await field.fill('Compare with our pilot.');
      await button('Save').click();
      await expect(editor.getByRole('alert')).toBeVisible();
      await expect(field).toHaveValue('Compare with our pilot.');
      await menu('Yellow');
      await button('Save').click();
      await expect(tags.first()).toHaveAttribute('data-group', 'yellow');
      const evidence = reader.locator('.evidence-tag');
      await expect(editor).toHaveCount(0);
      await tags.first().click();
      await expect(field).toHaveValue('Compare with our pilot.');
      await field.fill('Unsaved revision');
      await evidence.click();
      await expect(reader.locator('.evidence-card')).toContainText('Reported in the study.');
      const questions = [];
      const decline = async dialog => { questions.push(dialog.message()); await dialog.dismiss(); };
      page.on('dialog', decline);
      await button('Show in document').click();
      await expect(field).toHaveValue('Unsaved revision');
      await page.locator('.sidebar .library-link').click();
      await expect(field).toHaveValue('Unsaved revision');
      assert.deepEqual(questions, Array(2).fill('Discard this unsaved note?'));
      page.off('dialog', decline);
      await button('Cancel').click();
      await evidence.click();
      await reader.locator('.evidence-card button[aria-label="Close"]').click();
      await tool('Note').press('ArrowDown');
      await expect(reader.locator('.rail .group-swatch')).toHaveCount(5);
      await expect(reader.getByRole('menuitemradio', { name: 'Individual notes' })).toBeVisible();
      await shot('palette');
      await reader.getByRole('menuitemradio', { name: 'Purple' }).click();
      await container.focus(); await page.keyboard.press('m');
      const region = pageAt(1).locator('.region-capture');
      const box = await region.boundingBox();
      await page.mouse.move(box.x + box.width * .52, box.y + box.height * .47);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * .91, box.y + box.height * .625, { steps: 8 });
      await page.mouse.up();
      await count(2);
      await container.focus(); await page.keyboard.press('p');
      await go(2);
      await pageAt(2).locator('.point-capture').click({ position: { x: 200, y: 190 } });
      await field.fill('Check the rotated figure.'); await field.press('Enter');
      await count(3);
      await expect(pageAt(2).locator('.note-tag')).not.toHaveAttribute('data-group', /.+/);
      await shot('rotated');
      await container.focus(); await page.keyboard.press('v');
      if (await button('Close notes').isVisible()) await button('Close notes').click();
      failList = true;
      await toggle.click(); await button('Retry').click();
      await expect(reader.locator('.reading-row')).toHaveCount(3);
      await reader.locator('.reading-row').first().press('Enter');
      await expect(pageAt(1).locator('.note-tag.active')).toBeInViewport();
      await page.emulateMedia({ colorScheme: 'dark' });
      await shot('desktop-dark');
      const download = page.waitForEvent('download');
      await reader.getByRole('link', { name: 'Export PDF with notes' }).click();
      const saved = await download;
      assert.equal((await extractPdfAnnotations(fs.readFileSync(await saved.path()))).length, 3);
      await page.emulateMedia({ colorScheme: 'light', forcedColors: 'active' });
      await shot('contrast');
      await page.emulateMedia({ forcedColors: 'none' });
      await button('Close notes').click();
      await go(3);
      await container.focus(); await page.keyboard.press('p');
      await pageAt(3).locator('.point-capture').click({ position: { x: 254, y: 234 } });
      await field.fill('A scanned diagram.'); await field.press('Enter'); await count(4);
      await expect(pageAt(3).locator('.textLayer span')).toHaveCount(0);
      await pageAt(3).locator('.note-tag').click();
      await shot('scan');
      await menu('Delete note'); await count(3);
      await open(); await button('Undo').click(); await count(4);
      await toggle.click();
      await reader.locator('.reading-row').last().click(); await button('Close notes').click();
      const last = pageAt(3).locator('.note-tag');
      await expect(last).toBeInViewport(); await last.click();
      await expect(field).toHaveValue('A scanned diagram.');
      await menu('Delete note'); await count(3);
    } else {
      await press(toggle);
      await expect(reader.locator('dialog')).toBeVisible();
      await expect(reader.locator('.pdf-rail')).toBeHidden();
      await shot('phone-list');
      await press(reader.locator('.reading-row').first());
      await expect(reader.locator('dialog')).toHaveCount(0);
      await expect(reader.locator('.note-tag.active')).toBeInViewport();
      const session = await page.context().newCDPSession(page);
      const word = words.filter({ hasText: 'The target collection' }).first();
      const box = await word.boundingBox();
      await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] });
      await expect(reader.locator('.select-handle')).toHaveCount(2);
      await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await press(button('Add note'));
      await field.fill('Touch selection'); await field.press('Enter');
      await expect(field).toHaveValue('Touch selection\n');
      await page.emulateMedia({ colorScheme: 'dark' });
      await shot('phone-editor');
      await press(button('Save')); await count(4);
      await press(tool('Sticky note'));
      await pageAt(1).locator('.point-capture').tap({ position: { x: 101, y: 388 } });
      await field.fill('Tap to save'); await press(button('Save')); await count(5);
      assert.deepEqual(fs.readFileSync(library.file(hash)), bytes);

      const replacement = await PDFDocument.create();
      replacement.addPage([600, 800]).drawText(quote, { x: 66, y: 480 });
      const nextBytes = Buffer.from(await replacement.save());
      const linked = await library.add(nextBytes, [input], input.id);
      const entry = report.library.entries[input.id];
      entry.pdf = { ...entry.pdf, hash: linked.hash, pages: 1 };
      report.citations[0].findings.shift.stale = true;
      await open(); await count(5); await press(toggle);
      await expect(reader.locator('.reading-row').first()).toBeVisible();
      await expect(reader.getByText('Location unavailable').first()).toBeVisible();
      const unplaced = reader.locator('.reading-row').filter({ hasText: 'Tap to save' });
      await expect(unplaced).toContainText('Location unavailable');
      await expect(reader.locator('.evidence-tag')).toHaveCount(0);
      await shot('phone-replaced');
      await press(unplaced);
      await expect(field).toHaveValue('Tap to save');
      await press(button('Cancel'));
      await press(button('Close notes'));
      await expect(tags).toHaveCount(1);
      assert.deepEqual(fs.readFileSync(library.file(linked.hash)), nextBytes);

      await press(button('Back to References'));
      const notes = page.locator('.work-notes button');
      await expect(notes).toHaveCount(5);
      await expect(notes.filter({ hasText: 'Tap to save' })).toBeDisabled();
      const rematched = notes.filter({ hasText: 'Compare with our pilot.' });
      await expect(rematched).toContainText('p. 1');
      await press(rematched);
      await expect(reader.locator('.note-tag.active')).toBeInViewport();
      await expect(reader.locator('.note-tag.active')).toHaveAttribute('data-note', ids[0]);
    }
  } catch (error) {
    console.error(error.message, errors, await page.evaluate(() => ({ focus: document.activeElement?.outerHTML.slice(0, 350), selection: document.getSelection()?.toString(), tool: document.querySelector('.rail-tool[aria-pressed=true]')?.getAttribute('aria-label') })));
    throw error;
  } finally { await page.context().close(); }
}

try {
  await run(false);
  await run(true);
  assert.deepEqual(errors, []);
  assert.deepEqual(mutations, []);
  console.log('Reading notes passed on desktop and touch.');
} finally {
  await browser.close();
  await server.close();
  library.stop();
  fs.rmSync(data, { recursive: true, force: true });
}
