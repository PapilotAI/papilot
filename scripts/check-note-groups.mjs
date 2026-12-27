import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';
import { dragPdfText } from './pdf-selection-fixture.mjs';
import { regroupAnnotation } from '../src/note-groups.ts';
import { summarizeNotes } from '../src/notes.ts';

const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
// A converted document that arrives slowly: the frame has a document with
// no root element until the rest is sent.
let slowHtml = null, slowHead = '', contentError = null, contentLoads = 0;
server.get('/api/projects/paper/manuscript/html/content', async (request, reply) => {
  // Or an error in place of the document: the server's JSON, or a proxy's page.
  contentLoads++;
  if (contentError) return reply.code(contentError.status).type(contentError.type).send(contentError.body);
  reply.hijack();
  reply.raw.writeHead(200, { 'Content-Type': 'text/html; charset=UTF-8' });
  // The start of the document can arrive well before the rest of it.
  const head = slowHead;
  reply.raw.write('<!DOCTYPE html>\n' + head + ' '.repeat(4096));
  await slowHtml;
  reply.raw.end(htmlBody.replace('<!DOCTYPE html>', '').replace(head, ''));
});
await server.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 900 } });
const errors = []; page.on('pageerror', error => errors.push(error.message));
const origin = `http://127.0.0.1:${server.server.address().port}`;
const snapshot = { version: 'test', csrf: 'fixture', projects: [{ id: 'paper', name: 'Paper', path: '/tmp/paper' }], tasks: [], requests: [], runtime: { connected: true, authenticated: true, models: [] } };
const git = { branch: 'main', files: [] };
let notes = [], deleted = [], serial = 0;
const requests = [], items = new Map();
// The HTML reading fixture: its state per poll (told whether the poll asked
// for a retry), its converted document, and a hold or failure for note saves.
const htmlReady = { status: 'ready', key: 'html', document: 'main.tex' };
let htmlState = () => htmlReady, htmlBody = '<p>Reading sample</p>', saveHold = null, saveFails = false;
const htmlPolls = [], htmlDocuments = [], posted = [], edits = [];
// Another root document for the paper, when a test switches to one whose PDF did not build.
let rootDocument = null, otherSources = 0, servedDocuments = 0;
const diffRequests = [];
let editHold = null, editFails = false, liveSources = 'html';
const routeApi = async route => {
  const url = new URL(route.request().url()), json = value => route.fulfill({ json: value });
  if (url.pathname === '/api/updates') return route.fulfill({ json: { currentVersion: snapshot.version, latestVersion: null, phase: 'idle', checkedAt: 1, error: null, canUpdate: true } });
  if (url.pathname === '/api/runtime/requirements') return route.fulfill({ json: readyRequirements });
  if (url.pathname === '/api/state') return json(snapshot);
  if (url.pathname === '/api/note-alternatives') return route.fulfill({ json: { noteAlternatives: true, noteAlternativeRange: 'few' } });
  if (url.pathname === '/api/indirect-changes') return json({ indirectChanges: false });
  if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
  if (url.pathname.endsWith('/files')) return json({ document: null, files: [] });
  if (url.pathname.endsWith('/skills')) return json({ skills: [] });
  if (url.pathname.endsWith('/git/diff')) { diffRequests.push(url.searchParams.get('path')); return json({ path: url.searchParams.get('path'), diff: '' }); }
  if (url.pathname.endsWith('/git')) return json(git);
  if (url.pathname.endsWith('/manuscript/html')) {
    const retry = url.searchParams.get('retry') === '1';
    htmlPolls.push(retry); htmlDocuments.push(url.searchParams.get('document')); return json(htmlState(retry, url.searchParams.get('document')));
  }
  // "View in PDF" opens the PDF with the source at the passage's lines.
  if (url.pathname.endsWith('/manuscript/source')) return json({ file: 'main.tex', revision: 'r1', text: Array.from({ length: 45 }, (_, line) => `Source line ${line + 1}.`).join('\n'), base: null, passage: [0, 0], focus: [0, 0], drifted: false });
  if (url.pathname.endsWith('/manuscript/source/place')) return json({ place: null });
  if (url.pathname.endsWith('/library')) return json({ bibs: [], absent: [], missing: [], duplicates: [], similar: [], all_cited: false, checks: {}, pending: 0, confirmed: {}, uncited: 0, suggestions: [], entries: [], library: { pending: 0, entries: {} }, citations: [] });
  if (url.pathname.endsWith('/manuscript/completions')) return json({ bibliography: [], labels: [], macros: [], figures: [], texFiles: [] });
  if (url.pathname.endsWith('/manuscript/html/content') && (slowHtml || contentError)) return route.continue();
  if (url.pathname.endsWith('/manuscript/html/content')) {
    // The document as matched against other sources than the conversion's, for the next loads asked for.
    servedDocuments++;
    return route.fulfill({ contentType: 'text/html', body: otherSources-- > 0 ? htmlBody.replace('data-papilot-sources="html"', 'data-papilot-sources="other"') : htmlBody });
  }
  if (url.pathname.endsWith('/manuscript') && rootDocument) return json({ git, document: rootDocument.name, build: { status: 'failed' }, annotations: rootDocument.notes || [], noteSectionsPending: rootDocument.pending });
  if (url.pathname.endsWith('/manuscript')) return json({ git, document: 'main.tex', build: { status: 'ready', key: 'pdf', pages: [[612, 792], [612, 792]] }, annotations: notes });
  if (url.pathname.endsWith('/manuscript.pdf')) return route.fulfill({ contentType: 'application/pdf', body: fs.readFileSync('tests/fixtures/outline.pdf') });
  if (url.pathname.endsWith('/manuscript/words')) return json(JSON.parse(fs.readFileSync('tests/fixtures/outline-words.json', 'utf8'))[Number(url.searchParams.get('page'))]);
  if (url.pathname.endsWith('/annotations')) {
    const body = route.request().postDataJSON();
    posted.push(body);
    if (saveHold) await saveHold;
    // A note made on a document served from other sources is refused, as the server does.
    if (body.htmlSources && body.htmlSources !== liveSources) return route.fulfill({ status: 409, json: { error: 'This manuscript preview is out of date. Refresh it and try again.' } });
    if (saveFails) return route.fulfill({ status: 500, json: { error: 'The fixture refused to save this note.' } });
    const note = { ...body, comment: body.comment || '', id: `mark-${++serial}`, projectId: 'paper', source: null, createdAt: serial };
    notes.push(note); return json(note);
  }
  if (url.pathname.endsWith('/delete')) {
    const id = url.pathname.split('/').at(-2), note = notes.find(note => note.id === id);
    deleted.push(note); notes = notes.filter(note => note.id !== id); return json({ ok: true });
  }
  if (url.pathname.endsWith('/restore')) {
    const id = url.pathname.split('/').at(-2); notes.push(deleted.find(note => note.id === id)); notes.sort((a, b) => a.createdAt - b.createdAt); return json({ annotations: notes });
  }
  if (url.pathname.endsWith('/annotations/regroup')) {
    const edits = route.request().postDataJSON();
    const updated = edits.map(edit => regroupAnnotation(notes.find(note => note.id === edit.id), edit.group, edit.groupInstruction));
    notes = notes.map(note => updated.find(next => next.id === note.id) || note);
    return json({ annotations: updated });
  }
  if (/\/annotations\/[^/]+$/.test(url.pathname)) {
    const index = notes.findIndex(note => note.id === url.pathname.split('/').at(-1));
    const edit = route.request().postDataJSON();
    if (!('group' in edit)) {
      edits.push({ id: notes[index].id, comment: edit.comment });
      if (editHold) await editHold;
      if (editFails) return route.fulfill({ status: 500, json: { error: 'The fixture refused to save this edit.' } });
    }
    notes[index] = 'group' in edit ? regroupAnnotation(notes[index], edit.group, edit.groupInstruction) : { ...notes[index], comment: edit.comment };
    return json(notes[index]);
  }
  if (url.pathname === '/api/tasks') {
    const body = route.request().postDataJSON(); requests.push(body);
    const attached = notes.filter(note => body.annotations.includes(note.id));
    const task = { ...body, name: 'groups', status: 'queued', createdAt: Date.now(), updatedAt: Date.now(), review: null };
    snapshot.tasks.push(task); items.set(task.id, [{ id: 'group-request', taskId: task.id, type: 'user', text: body.instructions, meta: { notes: summarizeNotes(attached) }, createdAt: Date.now() }]);
    notes = notes.filter(note => !body.annotations.includes(note.id)); return json(task);
  }
  if (url.pathname.endsWith('/items')) return json({ items: items.get(url.pathname.split('/')[3]) || [] });
  if (url.pathname.endsWith('/note-results')) return json({ notes: [] });
  throw Error(`Unexpected fixture request ${url.pathname}`);
};
await page.route('**/api/**', routeApi);
// On wide viewers the note tool is the color picker: a click picks the tool,
// a second click opens the colors. Narrow viewers keep the toolbar's picker.
const noteTool = () => page.getByRole('toolbar', { name: 'Marking tools' }).getByRole('button', { name: 'Note', exact: true });
const picker = () => page.locator('.pdf-toolbar .group-select:visible, [aria-label="Marking tools"] .group-select:visible');
async function chooseGroup(name) {
  if (await noteTool().isVisible()) {
    if (await noteTool().getAttribute('aria-pressed') !== 'true') await noteTool().click();
    await noteTool().click();
  } else await picker().click();
  await page.getByRole('menuitemradio', { name, exact: true }).click();
}
async function selectText(index, automatic = true) {
  const word = page.locator('.page[data-page-number="1"] .textLayer span').filter({ hasText: /\S/ }).nth(index);
  if (automatic) return dragPdfText(page, word);
  // Leave a selection pending so the explicit Add to group button is tested.
  await word.evaluate(el => {
    const range = document.createRange(); range.selectNodeContents(el);
    const selection = document.getSelection(); selection.removeAllRanges(); selection.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  });
}
async function markPoint(note, target = page) {
  const mark = target.locator(`.note-layer [data-note="${note.id}"]`).first();
  await mark.scrollIntoViewIfNeeded();
  const rect = await mark.boundingBox();
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}
// Compare the controls a reader sees, including the primary action. A list
// row's quiet arrow has the same accessible name as the popover button.
const cardAppearance = card => card.evaluate(element => {
  const popup = getComputedStyle(element), send = getComputedStyle(element.querySelector('.note-send'));
  return [popup.width, popup.padding, popup.borderRadius, send.width, send.height, send.backgroundColor, send.color];
});
async function clickMark(note) {
  // A personal note's popover closes with Escape; it has no close button.
  const open = page.getByRole('dialog', { name: /^PDF note/ });
  if (await open.isVisible()) { await page.keyboard.press('Escape'); await expect(open).toHaveCount(0); }
  const { x, y } = await markPoint(note);
  await page.mouse.click(x, y);
  await expect(page.locator('.note-tag.active')).toHaveAttribute('data-note', note.id);
  await expect(page.getByRole('dialog', { name: /^PDF note/ })).toBeVisible();
}
try {
  await page.goto(origin);
  await page.locator('.page[data-page-number="1"] .textLayer span').first().waitFor();
  // Native touch scrolling can cancel a drag without a pointerup.
  await page.locator('.pdf-modes button[aria-label="HTML"]').click();
  const body = page.frameLocator('.html-reading-frame').locator('body');
  await expect(body).toContainText('Reading sample');
  // A paper without headings offers no contents menu, and nothing here calls the HTML view a PDF.
  await expect(page.locator('.html-reading').getByRole('button', { name: 'Contents', exact: true })).toHaveCount(0);
  await page.locator('button[aria-label="Hand"]:visible').click();
  await body.dispatchEvent('pointerdown', { pointerType: 'touch' });
  await expect(body).toHaveClass(/papilot-hand/);
  await body.dispatchEvent('pointercancel', { pointerType: 'touch' });
  await expect(body).not.toHaveClass(/papilot-hand/);
  await page.locator('.pdf-modes button[aria-label="PDF"]').click();
  await chooseGroup('Yellow');
  await selectText(0); await expect.poll(() => notes.length).toBe(1);
  await selectText(1); await expect.poll(() => notes.length).toBe(2);
  await expect(page.getByRole('textbox', { name: /^Edit note / })).toHaveCount(0);
  await page.getByRole('button', { name: /^My notes(?: · .+)?$/ }).click();
  await expect(page.locator('.annotation-group')).toHaveCount(1);
  await expect(page.locator('.annotation-group .group-header')).toContainText('2 locations');
  await page.getByRole('button', { name: 'Close notes', exact: true }).click();
  assert.deepEqual(notes.map(note => [note.group, note.comment]), [['yellow', ''], ['yellow', '']]);
  await page.locator('.pdf-container').focus();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
  await expect.poll(() => notes.length).toBe(1);
  await expect(page.getByRole('toolbar', { name: 'Marking tools' }).getByRole('button', { name: 'Redo', exact: true })).toBeEnabled();
  await selectText(2); await expect.poll(() => notes.length).toBe(2);
  // Color belongs to the note tool and carries over to the region tool in the rail.
  await page.getByRole('toolbar', { name: 'Marking tools' }).getByRole('button', { name: 'Region', exact: true }).click();
  const region = page.locator('.region-capture').first();
  // Wait for the drawing surface to settle and receive the pointer before
  // reading coordinates; the PDF can still move after switching tools.
  await region.hover({ position: { x: 60, y: 90 } });
  const regionBox = await region.boundingBox();
  await page.mouse.down();
  await page.mouse.move(regionBox.x + 180, regionBox.y + 150, { steps: 5 });
  await expect(page.locator('.note-box.draft')).toBeVisible();
  await page.mouse.up();
  await expect.poll(() => notes.length).toBe(3);
  assert.equal(notes.at(-1).group, 'yellow');
  assert.equal(notes.at(-1).rects, undefined);
  await expect(page.getByRole('textbox', { name: /^Edit note / })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await chooseGroup('Yellow');
  await clickMark(notes[0]);
  await clickMark(notes.at(-1));
  assert.equal(notes.length, 3, 'Clicking existing marks must not create annotations, even with a color selected');
  await page.locator('.pdf-container').focus();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
  await expect.poll(() => notes.length).toBe(2);
  await page.keyboard.press('Escape');
  await chooseGroup('Purple');
  await selectText(3); await expect.poll(() => notes.length).toBe(3);
  await page.getByRole('button', { name: /^My notes(?: · .+)?$/ }).click();
  await expect(page.locator('.annotation-group')).toHaveCount(2);
  await page.getByRole('button', { name: 'Close notes', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Start task', exact: true })).toBeDisabled();
  // Escape returns to Select; like a brush color, the group color stays for the next time.
  await page.keyboard.press('Escape');
  await expect(page.getByRole('toolbar', { name: 'Marking tools' }).getByRole('button', { name: 'Select', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(picker()).toHaveAttribute('data-group', 'purple');
  await page.reload();
  await page.getByRole('button', { name: /^My notes(?: · .+)?$/ }).click();
  await expect(page.locator('.annotation-group')).toHaveCount(2);
  await page.getByRole('button', { name: 'Close notes', exact: true }).click();
  await expect(page.locator('.note-tag[data-group="yellow"]')).toHaveCount(2);
  await page.getByRole('button', { name: 'Contents', exact: true }).click();
  await clickMark(notes[0]);
  await clickMark(notes[2]);
  await expect(page.getByRole('button', { name: 'Contents', exact: true })).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('tab', { name: 'New task', exact: true })).toHaveAttribute('aria-selected', 'true');
  // Dragging outside the card closes it while keeping normal PDF text selection.
  const dragMark = page.locator(`.note-mark[data-note="${notes[0].id}"]`).first();
  const dragBox = await dragMark.boundingBox();
  await page.mouse.move(dragBox.x + 1, dragBox.y + dragBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(dragBox.x + dragBox.width - 1, dragBox.y + dragBox.height / 2, { steps: 6 });
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => document.getSelection()?.toString().trim())).not.toBe('');
  await expect(page.getByRole('button', { name: 'Add note', exact: true })).toBeVisible();
  await expect(page.locator('.note-tag.active')).toHaveCount(0);
  assert.equal(notes.length, 3);
  const paper = await page.locator('.page[data-page-number="1"]').boundingBox();
  await page.mouse.click(paper.x + 20, paper.y + 20);
  await expect(page.getByRole('button', { name: 'Add note', exact: true })).toHaveCount(0);
  await clickMark(notes[1]);
  // Real touch events: a tap selects a note, whereas a long press still
  // selects text and dismisses the card without changing any saved annotation.
  const mobile = await browser.newPage({ locale: 'en-US', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  mobile.on('pageerror', error => errors.push(error.message));
  await mobile.route('**/api/**', routeApi);
  await mobile.goto(origin);
  await mobile.getByRole('group', { name: 'Manuscript view' }).getByRole('button', { name: 'PDF', exact: true }).click();
  const tap = await markPoint(notes[2], mobile);
  await mobile.touchscreen.tap(tap.x, tap.y);
  await expect(mobile.locator('.note-tag.active')).toHaveAttribute('data-note', notes[2].id);
  const phonePdfCard = await cardAppearance(mobile.locator('.pdf-personal-note[role="dialog"]'));
  const hold = await markPoint(notes[0], mobile), touch = await mobile.context().newCDPSession(mobile);
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [hold] });
  await expect(mobile.locator('.select-handle')).toHaveCount(2);
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect(mobile.locator('.note-tag.active')).toHaveCount(0);
  await mobile.touchscreen.tap(tap.x, tap.y);
  await expect(mobile.locator('.select-handle')).toHaveCount(0);
  await mobile.touchscreen.tap(hold.x, hold.y);
  await expect(mobile.locator('.note-tag.active')).toHaveAttribute('data-note', notes[0].id);
  assert.equal(notes.length, 3);
  await mobile.close();
  // The mark's own color is independent of the drawing tool. An unattached
  // annotation keeps its individual comment as it moves between library rows.
  await clickMark(notes[0]);
  const popup = page.locator('.pdf-personal-note[role="dialog"]');
  await popup.getByRole('button', { name: /^Edit note \d+$/ }).click();
  await popup.getByRole('textbox').fill('Keep this individual comment.');
  await popup.getByRole('textbox').press('Escape');
  await expect.poll(() => notes[0].comment).toBe('Keep this individual comment.');
  await clickMark(notes[0]);
  await popup.locator('.group-select').click();
  await page.getByRole('menuitemradio', { name: 'Red' }).click();
  await expect.poll(() => notes[0].group).toBe('red');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: /^My notes(?: · .+)?$/ }).click();
  const row = page.locator(`.notes-panel [data-note="${notes[0].id}"]`);
  await expect(row).toContainText('Keep this individual comment.');
  const edit = row.getByRole('button', { name: /^Edit note \d+$/ });
  await edit.click();
  const groupedEditor = row.getByRole('textbox');
  await groupedEditor.fill('Edited in the color group.');
  await groupedEditor.press('Escape');
  await expect(row).toContainText('Edited in the color group.');
  await expect(edit).toBeFocused();
  await edit.click();
  await groupedEditor.fill('');
  await groupedEditor.press('Escape');
  await expect.poll(() => notes[0].comment).toBe('');
  await edit.click();
  await groupedEditor.fill('Edited in the color group.');
  await groupedEditor.press('Escape');

  await row.locator('.group-select').click();
  await page.getByRole('menuitemradio', { name: 'Individual notes' }).click();
  await expect(row.locator('.group-select')).not.toHaveAttribute('data-group', /.+/);
  await expect(row).toContainText('Edited in the color group.');
  await row.locator('.group-select').click();
  await page.getByRole('menuitemradio', { name: 'Yellow' }).click();
  await expect(row.locator('.group-select')).toHaveAttribute('data-group', 'yellow');
  const header = color => page.locator(`.notes-panel .group-header .group-color-picker .group-select[data-group="${color}"]`);
  const hits = notes.filter(note => note.group === 'yellow').map(note => note.id);
  assert.equal(hits.length, 2);
  await header('yellow').click();
  await page.getByRole('menuitemradio', { name: 'Green' }).click();
  await expect(header('green')).toHaveCount(1);
  assert.deepEqual(notes.filter(note => note.group === 'green').map(note => note.id), hits);
  await header('green').click();
  await page.getByRole('menuitemradio', { name: 'Individual notes' }).click();
  await expect(header('green')).toHaveCount(0);
  await expect(row).toContainText('Edited in the color group.');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(header('green')).toHaveCount(1);
  assert.deepEqual(notes.filter(note => note.group === 'green').map(note => note.id), hits);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(header('yellow')).toHaveCount(1);
  assert.deepEqual(notes.filter(note => note.group === 'yellow').map(note => note.id), hits);
  await expect(row).toContainText('Edited in the color group.');

  await page.getByRole('button', { name: 'Select all notes for this task', exact: true }).click();
  await page.getByRole('button', { name: 'Close notes', exact: true }).click();
  await page.getByRole('tab', { name: 'New task', exact: true }).click();
  const yellowInstruction = page.getByRole('textbox', { name: 'Instructions for Yellow notes' });
  const purpleInstruction = page.getByRole('textbox', { name: 'Instructions for Purple notes' });
  await yellowInstruction.fill('Retain the examples.');
  await purpleInstruction.fill('Shorten the explanations.');
  await page.locator('.task-notes-panel .group-header .group-color-picker button[data-group="yellow"]').click();
  await page.getByRole('menuitemradio', { name: 'Purple' }).click();
  await expect(yellowInstruction).toHaveCount(0);
  await expect(purpleInstruction).toHaveValue('Shorten the explanations.');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(yellowInstruction).toHaveValue('Retain the examples.');
  await expect(purpleInstruction).toHaveValue('Shorten the explanations.');
  await yellowInstruction.clear(); await purpleInstruction.clear();
  await page.getByRole('textbox', { name: 'Describe the revision' }).fill('Explain yellow selections. Shorten purple selections.');
  await page.screenshot({ path: 'test-results/note-groups-desktop.png', fullPage: true });
  await page.getByRole('button', { name: 'Start task', exact: true }).click();
  await expect.poll(() => requests.length).toBe(1);
  await expect(page.locator('.new-task-panel .annotation-group')).toHaveCount(0);
  // The task's chat comes forward over New task, whose draft is cleared.
  await expect(page.locator('.new-task-panel textarea')).toHaveValue('');
  await page.locator('.task-link').first().click();
  await expect(page.locator('.thread .annotation-group')).toHaveCount(2);
  await expect(page.locator('.notes-request')).toHaveText('Explain yellow selections. Shorten purple selections.');
  await page.locator('.manuscript-link').click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('group', { name: 'Manuscript view' }).getByRole('button', { name: 'PDF', exact: true }).click();
  await page.getByLabel('Page number').fill('1');
  await page.getByLabel('Page number').press('Enter');
  await chooseGroup('Yellow');
  await selectText(0, false);
  await page.getByRole('button', { name: 'Add to Yellow', exact: true }).click();
  await expect.poll(() => notes.length).toBe(1);
  await expect(page.getByRole('textbox', { name: /^Edit note / })).toHaveCount(0);
  await chooseGroup('Individual notes');
  await page.getByRole('button', { name: /^My notes(?: · .+)?$/ }).click();
  await expect(page.locator('.annotation-group')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Notes in this task' })).toHaveCount(0);
  await page.locator('.pdf-reading-notes').evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
  await page.screenshot({ path: 'test-results/note-groups-mobile.png', fullPage: true });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  // Agent-created annotations with both group and stamp, and individual stamped notes,
  // render stamps in My notes (grouped & individual), keep group color on PDF marks/tags,
  // and display both stamp and color picker in the PDF popover.
  await page.setViewportSize({ width: 1440, height: 900 });
  notes = [
    { id: 'agent-grouped-stamped', projectId: 'paper', key: 'pdf', page: 0, rect: [0.12, 0.14, 0.45, 0.17], rects: [[0.12, 0.14, 0.45, 0.17]], quote: 'Grouped stamped passage', comment: 'Verify this assumption.', group: 'green', stamp: 'Verify', source: null, createdAt: 100 },
    { id: 'agent-grouped-stamp-only', projectId: 'paper', key: 'pdf', page: 0, rect: [0.12, 0.22, 0.45, 0.25], rects: [[0.12, 0.22, 0.45, 0.25]], quote: 'Grouped highlight with stamp', comment: '', group: 'green', stamp: 'Check', source: null, createdAt: 101 },
    { id: 'agent-individual-stamped', projectId: 'paper', key: 'pdf', page: 0, rect: [0.12, 0.30, 0.45, 0.33], rects: [[0.12, 0.30, 0.45, 0.33]], quote: 'Individual stamped passage', comment: 'Tighten this wording.', stamp: 'Polish', source: null, createdAt: 102 },
  ];
  await page.reload();
  await page.locator('.page[data-page-number="1"] .textLayer span').first().waitFor();
  const groupedTag = page.locator('.note-tag[data-note="agent-grouped-stamped"]');
  const individualTag = page.locator('.note-tag[data-note="agent-individual-stamped"]');
  await expect(groupedTag).toContainText('Verify');
  await expect(individualTag).toContainText('Polish');
  const colors = await page.evaluate(() => ({
    groupedBg: getComputedStyle(document.querySelector('.note-tag[data-note="agent-grouped-stamped"]')).backgroundColor,
    individualBg: getComputedStyle(document.querySelector('.note-tag[data-note="agent-individual-stamped"]')).backgroundColor,
  }));
  assert.equal(colors.groupedBg, 'rgb(20, 163, 90)', 'Grouped+stamped tag must keep its green group color');
  assert.notEqual(colors.individualBg, colors.groupedBg, 'Individual stamped tag keeps its stamp color');
  await groupedTag.click();
  const stampedPopover = page.locator('.pdf-personal-note[role="dialog"]');
  await expect(stampedPopover).toBeVisible();
  await expect(stampedPopover.locator('.pdf-note-stamp')).toHaveText('Verify');
  await expect(stampedPopover.locator('.group-select')).toHaveAttribute('data-group', 'green');
  await stampedPopover.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
  await page.screenshot({ path: 'test-results/note-groups-stamp-popover.png', fullPage: true });
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: /^My notes(?: · .+)?$/ }).click();
  const groupedRow = page.locator('.notes-panel [data-note="agent-grouped-stamped"]');
  const groupedEmptyRow = page.locator('.notes-panel [data-note="agent-grouped-stamp-only"]');
  const individualRow = page.locator('.notes-panel [data-note="agent-individual-stamped"]');
  await expect(groupedRow.locator('.pdf-note-stamp')).toHaveText('Verify');
  await expect(groupedRow).toContainText('Verify this assumption.');
  await expect(groupedEmptyRow.locator('.pdf-note-stamp')).toHaveText('Check');
  await expect(individualRow.locator('.pdf-note-stamp')).toHaveText('Polish');
  await expect(individualRow).toContainText('Tighten this wording.');
  await page.locator('.pdf-reading-notes').evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)));
  await page.screenshot({ path: 'test-results/note-groups-stamps-panel.png', fullPage: true });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({ path: 'test-results/note-groups-stamps-dark.png', fullPage: true });
  await page.emulateMedia({ colorScheme: 'light' });

  // --- HTML reading: retry, failed saves, anchor precision, shared source lines ---
  const pdfMode = page.locator('.pdf-modes button[aria-label="PDF"]'), htmlMode = page.locator('.pdf-modes button[aria-label="HTML"]');
  const pdfText = page.locator('.page[data-page-number="1"] .textLayer span').first();
  const readerFrame = page.locator('.html-reading-frame'), reader = page.frameLocator('.html-reading-frame');
  notes = [];
  await page.keyboard.press('Escape');
  await page.reload();
  await pdfText.waitFor();
  // A conversion that fails again at once. Each "Try building again" asks
  // the server to retry exactly once; the polls that follow must not, or
  // the server restarts the conversion forever and the failure never shows.
  let converts = false;
  const failed = { status: 'failed', document: 'main.tex', error: 'Converting to HTML failed.\nfixture converter exploded' };
  htmlState = retry => converts ? htmlReady : retry ? { status: 'building', document: 'main.tex' } : failed;
  htmlPolls.length = 0;
  await htmlMode.click();
  const tryAgain = page.getByRole('button', { name: 'Try building again', exact: true });
  const failure = page.locator('.review-placeholder [role="alert"]');
  await expect(failure).toContainText('fixture converter exploded');
  assert.deepEqual(htmlPolls.filter(Boolean), [], 'opening the reader does not ask for a retry');
  await tryAgain.click();
  await expect(page.getByText('Preparing the HTML reading view…')).toBeVisible();
  await expect(failure).toContainText('fixture converter exploded', { timeout: 10_000 });
  await expect(tryAgain).toBeVisible();
  assert.equal(htmlPolls.filter(Boolean).length, 1, 'one click retries once; the building polls after it do not');
  await tryAgain.click();
  await expect(page.getByText('Preparing the HTML reading view…')).toBeVisible();
  await expect(failure).toContainText('fixture converter exploded', { timeout: 10_000 });
  assert.equal(htmlPolls.filter(Boolean).length, 2, 'a later click retries again');
  await page.screenshot({ path: 'test-results/html-reading-failed-retry.png', fullPage: true });
  await page.getByRole('button', { name: 'Back to PDF', exact: true }).click();
  await expect(pdfText).toBeVisible();
  await expect(readerFrame).toHaveCount(0);
  // A third retry that succeeds reaches the document through ordinary polling.
  // The list rules latexml-oxide's LaTeXML.css ships: items do not wrap, and
  // an item's first paragraph is an inline block beside its bullet.
  const converterListCss = `.ltx_para{display:block}.ltx_itemize .ltx_item,.ltx_enumerate .ltx_item{display:list-item;white-space:nowrap}
    li.ltx_item>.ltx_tag{display:inline-block;margin-left:-1.5em;min-width:1.5em;text-align:right}
    .ltx_item .ltx_tag+.ltx_para{display:inline-block;vertical-align:top}.ltx_item .ltx_tag+.ltx_para .ltx_p{display:inline}
    .ltx_p{text-indent:0em;white-space:normal}`;
  const longSelection = Array.from({ length: 12 }, (_, index) => `Sentence ${index + 1} of a long selected passage keeps all of its words.`).join(' ');
  const longEntry = '[1] A reference that has a long title. ' + 'The role of the experiments in validating the results. '.repeat(20).trim();
  const stamp = (lines, extra = '') => `data-papilot-file="main.tex" data-papilot-lines="${lines}-${lines}" data-papilot-kind="para"${extra}`;
  htmlBody = `<!DOCTYPE html><html data-papilot-sources="html"><h2 id="intro" data-papilot-file="main.tex" data-papilot-lines="3-3" data-papilot-kind="heading">Introduction</h2>
    <p id="short" ${stamp(3, ' data-papilot-precision="section"')}>Hi.</p>
    <p id="exact" ${stamp(8)}>A paragraph long enough to anchor against the source text here.</p>
    <p id="first" ${stamp(21)}>First short paragraph.</p>
    <p id="second" ${stamp(21)}>The distinctive longer paragraph has its own quote and anchor.</p>
    <h2 id="results" data-papilot-file="main.tex" data-papilot-lines="30-30" data-papilot-kind="heading">Results</h2>
    <p id="results-text" ${stamp(30)}>Here we describe the complete results of the study and present data.</p>
    <ul><li id="item-one" ${stamp(40)}>First item about the apparatus.</li><li id="item-two" ${stamp(40)}>Second item about the calibration.</li></ul>
    <p id="buffer" ${stamp(50)}>Buffer at rest.</p><p id="acidity" ${stamp(50)}>Final pH stayed stable.</p>
    <p id="cjk-one" ${stamp(60)}>第一段没有相关内容。</p><p id="cjk-two" ${stamp(60)}>第二段讨论模型的误差。</p>
    <style>${converterListCss}</style>
    <ul class="ltx_itemize"><li id="annotated-item" class="ltx_item" style="list-style-type:none;" ${stamp(70)}><span class="ltx_tag ltx_tag_item">•</span> <div class="ltx_para"><p class="ltx_p">A list item long enough to wrap onto another line on a phone and carry its note badge at the end.</p></div></li>
      <li id="plain-item" class="ltx_item" style="list-style-type:none;" ${stamp(71)}><span class="ltx_tag ltx_tag_item">•</span> <div class="ltx_para"><p class="ltx_p">An item without a note that is also long enough to wrap onto another line on a phone screen.</p></div></li></ul>
    <style>.ltx_table{display:flex;flex-direction:column;align-items:center}.ltx_tabular{display:inline-table;border-collapse:collapse}.ltx_td{white-space:nowrap;padding:0 5px}</style>
    <figure class="ltx_table" id="wide-table" ${stamp(75)}><table class="ltx_tabular"><tbody><tr>${Array.from({ length: 12 }, (_, index) => `<td class="ltx_td">Column ${index + 1} value</td>`).join('')}</tr></tbody></table></figure>
    <p id="long" ${stamp(80)}>${longSelection}</p>
    <ul><li id="same-one" ${stamp(90)}>First sample phrase.</li><li id="same-two" ${stamp(90)}>Second sample phrase.</li></ul>
    <ul class="ltx_biblist"><li class="ltx_bibitem" id="bib.smith2020">${longEntry}</li></ul>`;
  await htmlMode.click();
  await expect(failure).toContainText('fixture converter exploded');
  htmlState = retry => { if (retry) converts = true; return converts ? retry ? { status: 'building', document: 'main.tex' } : htmlReady : failed; };
  await tryAgain.click();
  await expect(reader.locator('#exact')).toBeVisible({ timeout: 10_000 });
  htmlState = () => htmlReady;

  // A conversion that is ready but whose document does not arrive is not
  // shown as if the error were the paper: the reader says so, offers the
  // PDF, and tries again when asked, until the document comes.
  await pdfMode.click();
  await expect(pdfText).toBeVisible();
  const lost = page.locator('.html-reading .review-placeholder');
  contentError = { status: 503, type: 'application/json', body: JSON.stringify({ error: 'Temporarily unavailable' }) }; contentLoads = 0;
  await htmlMode.click();
  await expect(lost.getByRole('alert')).toHaveText('Check your connection and try again.');
  await expect(readerFrame).toHaveCount(0);
  await expect(page.getByText('Temporarily unavailable')).toHaveCount(0);
  await expect(page.getByText('This part of the HTML view cannot be annotated yet. Switch to PDF to mark it.')).toHaveCount(0);
  await page.screenshot({ path: 'test-results/html-reading-content-failed.png', fullPage: true });
  await lost.getByRole('button', { name: 'Back to PDF', exact: true }).click();
  await expect(pdfText).toBeVisible();
  contentError = { status: 502, type: 'text/html', body: '<!DOCTYPE html><h1>Bad gateway</h1>' };
  await htmlMode.click();
  await expect(lost.getByRole('alert')).toBeVisible();
  await expect.poll(() => contentLoads).toBe(2);
  await lost.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect.poll(() => contentLoads).toBe(3);
  await expect(lost.getByRole('alert')).toBeVisible();
  await expect(readerFrame).toHaveCount(0);
  contentError = null;
  await lost.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(reader.locator('#exact')).toBeVisible();
  await expect(lost).toHaveCount(0);

  // A note made on a document whose sources have changed since it was
  // served is refused with its text kept: the lines it names may hold other
  // text now. It is not sent again by itself, a retry still names the
  // document the draft was made on, and it saves once that is current.
  await page.getByRole('toolbar', { name: 'Marking tools' }).filter({ visible: true }).getByRole('button', { name: 'Note', exact: true }).click();
  await reader.locator('#exact').click();
  const staleSheet = page.getByRole('dialog', { name: 'Annotate', exact: true });
  await staleSheet.getByRole('textbox').fill('Written on an older version.');
  liveSources = 'sources-2'; posted.length = 0;
  await staleSheet.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(staleSheet.getByRole('alert')).toContainText('out of date');
  await expect(staleSheet.getByRole('textbox')).toHaveValue('Written on an older version.');
  assert.deepEqual([posted.length, posted[0].htmlKey, posted[0].htmlSources, notes.length], [1, 'html', 'html', 0]);
  await page.waitForTimeout(400);
  assert.equal(posted.length, 1, 'the refused note is not sent again by itself');
  await staleSheet.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => posted.length).toBe(2);
  assert.equal(posted[1].htmlSources, 'html', 'a retry still names the document the draft was made on');
  await expect(staleSheet.getByRole('textbox')).toHaveValue('Written on an older version.');
  liveSources = 'html';
  await staleSheet.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(staleSheet).toHaveCount(0);
  assert.deepEqual([posted.length, notes.length, notes[0].comment], [3, 1, 'Written on an older version.']);
  notes = [];
  await page.reload();
  await htmlMode.click();
  await expect(reader.locator('#exact')).toBeVisible();

  // A note whose save fails stays open with its text: "View in PDF" must
  // not leave the reader while the save is running or after it failed.
  const htmlTools = page.getByRole('toolbar', { name: 'Marking tools' }).filter({ visible: true });
  const htmlNote = htmlTools.getByRole('button', { name: 'Note', exact: true });
  // The reader starts on Select each time it opens; pick the note tool.
  const tapWithNote = async id => {
    if (await htmlNote.getAttribute('aria-pressed') !== 'true') await htmlNote.click();
    await reader.locator(`#${id}`).click();
  };
  await tapWithNote('exact');
  const sheet = page.getByRole('dialog', { name: 'Annotate', exact: true });
  const viewInPdf = sheet.getByRole('button', { name: 'View in PDF', exact: true });
  await sheet.getByRole('textbox').fill('Typed text that must survive a failed save.');
  let release; saveHold = new Promise(resolve => { release = resolve; }); saveFails = true; posted.length = 0;
  await viewInPdf.click();
  await expect(viewInPdf).toBeDisabled();
  await expect(sheet.getByRole('button', { name: 'Saving…', exact: true })).toBeDisabled();
  await expect(readerFrame).toBeVisible();
  release(); saveHold = null;
  await expect(sheet.getByRole('alert')).toBeVisible();
  await expect(viewInPdf).toBeEnabled();
  await expect(readerFrame).toBeVisible();
  await expect(sheet.getByRole('textbox')).toHaveValue('Typed text that must survive a failed save.');
  assert.equal(notes.length, 0);
  await page.screenshot({ path: 'test-results/html-reading-save-failed.png', fullPage: true });
  saveFails = false;
  await viewInPdf.click();
  await expect(pdfText).toBeVisible();
  await expect(readerFrame).toHaveCount(0);
  assert.equal(notes.length, 1, 'the retried save stored the note before leaving');
  assert.equal(posted.length, 2);
  assert.equal(posted[1].comment, 'Typed text that must survive a failed save.');
  assert.deepEqual([posted[1].source, posted[1].anchorPrecision], [{ file: 'main.tex', lines: [8, 8] }, 'exact'], 'a matched paragraph is its own exact source');
  // A block stamped with its section heading's lines is section-level.
  await htmlMode.click();
  await tapWithNote('short');
  await sheet.getByRole('textbox').fill('Short paragraph note.');
  await sheet.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => notes.length).toBe(2);
  assert.deepEqual([posted[2].source, posted[2].anchorPrecision, posted[2].quote], [{ file: 'main.tex', lines: [3, 3] }, 'section', 'Hi.'],
    'the heading lines are not the exact source of the paragraph that borrowed them');

  // Passages sharing a source line are told apart by the quoted words.
  const placed = (id, lines, quote) => ({ id, projectId: 'paper', key: 'pdf', page: 0, rect: [0, 0, 1, 0.001], quote, comment: 'Shared line.', anchorPrecision: 'exact', source: { file: 'main.tex', lines: [lines, lines] }, createdAt: 200 + lines });
  notes = [placed('second-paragraph', 21, 'own quote and anchor'), placed('heading-text', 30, 'complete results of the study'), placed('second-item', 40, 'Second item about the calibration.'),
    // A two-character selection still names its passage among those sharing the line.
    placed('two-letters', 50, 'pH'), placed('two-characters', 60, '模型'), { ...placed('list-item', 70, 'A list item long enough'), group: 'green' },
    // A word repeated in two passages written on one source line: the
    // offsets and neighbouring text stored with the selection name the
    // passage; without them the note is shown as ambiguous, not exact.
    { ...placed('repeat-second', 90, 'sample'), textSpan: { start: 7, end: 13, before: 'Second ', after: ' phrase.' } }, placed('repeat-unknown', 90, 'sample')];
  await page.reload();
  await htmlMode.click();
  for (const [id, note] of [['second', 'second-paragraph'], ['results-text', 'heading-text'], ['item-two', 'second-item'], ['acidity', 'two-letters'], ['cjk-two', 'two-characters']])
    await expect(reader.locator(`#${id}`)).toHaveAttribute('data-papilot-note-ids', note);
  for (const id of ['first', 'results', 'item-one', 'buffer', 'cjk-one']) await expect(reader.locator(`#${id}`)).not.toHaveAttribute('data-papilot-note-ids', /.+/);
  await expect(reader.locator('#same-two')).toHaveAttribute('data-papilot-note-ids', /(^| )repeat-second( |$)/);
  await expect(reader.locator('#same-two mark[data-papilot-note-id="repeat-second"]')).toHaveText('sample');
  await expect(reader.locator('#same-one')).not.toHaveAttribute('data-papilot-note-ids', /repeat-second/);
  await expect(reader.locator('mark[data-papilot-note-id="repeat-unknown"]')).toHaveCount(0);
  await expect(reader.locator('.papilot-note-tag[data-note="repeat-unknown"]')).toHaveAttribute('data-state', 'approximate');
  await expect(reader.locator('.papilot-note-tag[data-note="repeat-second"]')).not.toHaveAttribute('data-state', 'approximate');
  // Each note has a tag in the page margin with its real number and its
  // group's colour, and the words it quotes carry that colour too.
  const tag = id => reader.locator(`.papilot-note-tag[data-note="${id}"]`);
  for (const [index, note] of notes.entries()) await expect(tag(note.id)).toHaveAttribute('data-label', String(index + 1));
  await expect(reader.locator('.papilot-note-tag')).toHaveCount(notes.length);
  await expect(tag('list-item')).toHaveAttribute('data-group', 'green');
  const fill = locator => locator.evaluate(element => getComputedStyle(element).backgroundColor);
  assert.notEqual(await fill(tag('list-item')), await fill(tag('second-item')), 'a group note\'s tag has its group\'s colour');
  assert.notEqual(await fill(reader.locator('mark[data-papilot-note-id="list-item"]').first()), await fill(reader.locator('mark[data-papilot-note-id="second-paragraph"]').first()), 'and so do its words');
  const [tagLeft, tagRight, frameWidth] = await tag('list-item').evaluate(element => { const rect = element.getBoundingClientRect(); return [rect.left, rect.right, element.ownerDocument.documentElement.clientWidth]; });
  assert.ok(tagLeft >= 0 && tagRight <= frameWidth, 'tags sit inside the page');
  // The reader's own header: one row, no scroll percentage, and find that
  // does not call the document a PDF.
  const readerBar = page.locator('.html-reading .pdf-toolbar');
  assert.ok((await readerBar.boundingBox()).height <= 48, 'the header is one row');
  await expect(readerBar).not.toContainText('%');
  await expect(page.locator('.html-reading').getByRole('button', { name: 'Find in PDF', exact: true })).toHaveCount(0);
  await page.locator('.html-reading').getByRole('button', { name: 'Search', exact: true }).filter({ visible: true }).first().click();
  await expect(page.getByRole('textbox', { name: 'Search', exact: true })).toBeVisible();
  await expect(page.locator('.html-reading').getByPlaceholder('Find in PDF')).toHaveCount(0);
  await page.keyboard.press('Escape');
  // Contents and the history it leaves are worded for the manuscript, not the PDF.
  const htmlContents = page.locator('.html-reading').getByRole('button', { name: 'Contents', exact: true });
  await reader.locator('#bib\\.smith2020').evaluate(element => element.scrollIntoView({ block: 'end' }));
  await htmlContents.click();
  await page.getByRole('menuitemradio', { name: 'Introduction', exact: true }).click();
  const htmlHistory = page.locator('.html-reading').getByRole('group', { name: 'Navigate', exact: true });
  await expect(htmlHistory.getByRole('button', { name: 'Go back', exact: true })).toHaveAttribute('title', /^Go back \(/);
  await expect.poll(() => reader.locator('html').evaluate(root => root.scrollTop)).toBeLessThan(100);
  await htmlHistory.getByRole('button', { name: 'Go back', exact: true }).click();
  await expect(htmlHistory.getByRole('button', { name: 'Go forward', exact: true })).toHaveAttribute('title', /^Go forward \(/);
  await expect(page.locator('.html-reading').getByRole('button', { name: /in PDF$/ })).toHaveCount(0);
  await expect(page.locator('.html-reading').getByRole('group', { name: 'PDF navigation', exact: true })).toHaveCount(0);
  await page.screenshot({ path: 'test-results/html-reading-shared-lines.png', fullPage: true });
  // Changing the text size while a slow document is still arriving waits
  // for it instead of reaching into a document that has no root yet.
  await pdfMode.click();
  await expect(pdfText).toBeVisible();
  let sendHtml; slowHtml = new Promise(resolve => { sendHtml = resolve; });
  await htmlMode.click();
  await expect.poll(() => readerFrame.evaluate(frame => Boolean(frame.contentDocument && !frame.contentDocument.documentElement && frame.contentDocument.location.pathname.endsWith('/content')))).toBe(true);
  // Until the document's headings arrive there is no contents menu to word.
  await expect(page.locator('.html-reading').getByText(/PDF is ready|PDF has no bookmarks/)).toHaveCount(0);
  const textSize = page.locator('.html-reading').getByRole('button', { name: 'Text size', exact: true }).filter({ visible: true }).first();
  await textSize.click();
  await page.getByRole('menuitemradio', { name: '110%', exact: true }).click();
  await textSize.click();
  await page.getByRole('menuitemradio', { name: 'Full width', exact: true }).click();
  assert.deepEqual(errors, []);
  sendHtml(); slowHtml = null;
  await expect(reader.locator('#exact')).toBeVisible();
  await expect.poll(() => reader.locator('html').evaluate(root => [root.style.getPropertyValue('--papilot-reading-scale'), root.style.getPropertyValue('--papilot-column')])).toEqual(['1.1', '100%']);
  await textSize.click();
  await page.getByRole('menuitemradio', { name: '100%', exact: true }).click();
  await textSize.click();
  await page.getByRole('menuitemradio', { name: 'Standard', exact: true }).click();
  // Notes are placed against the whole document: passages that arrive after
  // the first ones were read (here because the theme changed meanwhile) get
  // their notes too.
  await pdfMode.click();
  await expect(pdfText).toBeVisible();
  slowHead = htmlBody.slice(htmlBody.indexOf('<h2 id="intro"'), htmlBody.indexOf('<p id="first"'));
  slowHtml = new Promise(resolve => { sendHtml = resolve; });
  await htmlMode.click();
  await expect(reader.locator('#exact')).toBeVisible();
  await expect(reader.locator('#second')).toHaveCount(0);
  await page.evaluate(() => document.documentElement.style.setProperty('--fixture-theme-change', '1'));
  await page.waitForTimeout(300);
  await page.evaluate(() => document.documentElement.style.removeProperty('--fixture-theme-change'));
  await page.waitForTimeout(300);
  // A search made meanwhile finds what has arrived, and the rest once it has.
  await page.locator('.html-reading').getByRole('button', { name: 'Search', exact: true }).filter({ visible: true }).first().click();
  await page.getByRole('textbox', { name: 'Search', exact: true }).fill('calibration');
  await expect(page.locator('.html-reading .pdf-find-count')).toHaveText('No matches');
  sendHtml(); slowHtml = null; slowHead = '';
  await expect(page.locator('.html-reading .pdf-find-count')).toHaveText('1 of 1');
  await page.keyboard.press('Escape');
  for (const [id, note] of [['second', 'second-paragraph'], ['results-text', 'heading-text'], ['item-two', 'second-item']])
    await expect(reader.locator(`#${id}`)).toHaveAttribute('data-papilot-note-ids', note);
  await expect(reader.locator('#exact')).not.toHaveAttribute('data-papilot-note-ids', /.+/);
  await expect(reader.locator('.papilot-note-tag')).toHaveCount(notes.length);
  await pdfMode.click();
  await expect(pdfText).toBeVisible();
  // An edit left open on an existing note is typed text too: leaving the
  // sheet or the reader saves it first and stays when that fails.
  notes = [...notes, placed('second-paragraph-b', 21, 'distinctive longer paragraph')];
  await page.reload();
  await htmlMode.click();
  const openNotes = async () => { await reader.locator('#second').click({ position: { x: 6, y: 6 } }); await expect(sheet).toBeVisible(); };
  const noteRow = id => sheet.locator('.html-reading-existing li').nth(notes.findIndex(note => note.id === id) < notes.findIndex(note => note.id === 'second-paragraph-b') ? 0 : 1);
  const editBox = sheet.getByRole('textbox', { name: /^Edit note \d+$/ }), newBox = sheet.locator('.html-reading-input');
  const editButton = id => noteRow(id).getByRole('button', { name: /^Edit note \d+$/ });
  const startEdit = (id, text) => editButton(id).click().then(() => editBox.fill(text));
  // As in PDF, start another note by selecting text in the same passage.
  const startNote = async () => {
    await expect(tag('second-paragraph-b')).toBeVisible();
    await reader.locator('#second').selectText();
    await page.getByRole('button', { name: 'Add note', exact: true }).click();
    await expect(newBox).toBeFocused();
  };
  const checkNoteCard = async card => {
    await expect(card.getByRole('button', { name: 'View in PDF', exact: true })).toBeVisible();
    await expect(card.getByRole('button', { name: 'Add note', exact: true })).toHaveCount(0);
    await expect(card.locator('.html-reading-input')).toHaveCount(0);
  };
  const comment = id => notes.find(note => note.id === id).comment;
  await openNotes();
  await expect(sheet.locator('.html-reading-existing li')).toHaveCount(2);
  await checkNoteCard(sheet);
  await expect(sheet.locator('.html-reading-existing .note-tag')).toHaveText(['1', String(notes.length)]);
  for (const row of [0, 1]) await expect(sheet.locator('.html-reading-existing li').nth(row).getByRole('button', { name: /^Delete note/ })).toHaveCount(1);
  await page.screenshot({ path: 'test-results/html-reading-notes.png', fullPage: true, animations: 'disabled' });
  // "View in PDF" waits for the edit to save and keeps the text on failure.
  edits.length = 0; posted.length = 0;
  await startEdit('second-paragraph', 'Edited text that must not be lost.');
  let releaseEdit; editHold = new Promise(resolve => { releaseEdit = resolve; }); editFails = true;
  await viewInPdf.click();
  await expect(viewInPdf).toBeDisabled();
  await expect(readerFrame).toBeVisible();
  releaseEdit(); editHold = null;
  await expect(sheet.getByRole('alert')).toContainText('refused to save this edit');
  await expect(editBox).toHaveValue('Edited text that must not be lost.');
  await expect(readerFrame).toBeVisible();
  assert.deepEqual([edits.length, comment('second-paragraph')], [1, 'Shared line.']);
  await page.screenshot({ path: 'test-results/html-reading-edit-failed.png', fullPage: true });
  editFails = false;
  await viewInPdf.click();
  await expect(pdfText).toBeVisible();
  await expect(readerFrame).toHaveCount(0);
  assert.deepEqual([edits.length, comment('second-paragraph'), posted.length], [2, 'Edited text that must not be lost.', 0], 'the edit was saved and no empty note was created');
  // An edit and a new note together: the edit goes first, and a failure of
  // either keeps both texts without sending the other twice.
  await htmlMode.click();
  await startNote();
  await startEdit('second-paragraph-b', 'Second edit beside a new note.');
  await newBox.fill('New note beside an edit.');
  edits.length = 0; editFails = true;
  await viewInPdf.click();
  await expect(sheet.getByRole('alert')).toContainText('refused to save this edit');
  await expect(editBox).toHaveValue('Second edit beside a new note.');
  await expect(newBox).toHaveValue('New note beside an edit.');
  assert.deepEqual([edits.length, posted.length], [1, 0], 'the new note waits for the edit');
  editFails = false; saveFails = true;
  await viewInPdf.click();
  await expect(sheet.getByRole('alert')).toContainText('refused to save this note');
  await expect(editBox).toHaveCount(0);
  await expect(newBox).toHaveValue('New note beside an edit.');
  await expect(readerFrame).toBeVisible();
  assert.deepEqual([edits.length, comment('second-paragraph-b'), posted.length], [2, 'Second edit beside a new note.', 1]);
  saveFails = false;
  await viewInPdf.click();
  await expect(pdfText).toBeVisible();
  assert.deepEqual([edits.length, posted.length, posted[1].comment], [2, 2, 'New note beside an edit.'], 'the retry sends only the note that failed');
  notes = notes.filter(note => note.comment !== 'New note beside an edit.');
  await page.reload();
  // Starting another edit saves the open one; Cancel on the edit or on the
  // sheet still discards.
  await htmlMode.click();
  await startNote();
  edits.length = 0;
  await startEdit('second-paragraph', 'Saved by starting another edit.');
  await editButton('second-paragraph-b').click();
  await expect(editBox).toHaveValue('Second edit beside a new note.');
  assert.deepEqual(edits, [{ id: 'second-paragraph', comment: 'Saved by starting another edit.' }]);
  await editBox.fill('Discarded by the edit\'s Cancel.');
  await sheet.locator('.html-reading-note-edit').getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(editBox).toHaveCount(0);
  await startEdit('second-paragraph-b', 'Discarded by the sheet\'s Cancel.');
  await sheet.locator('.html-reading-sheet-actions').getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  assert.deepEqual([edits.length, comment('second-paragraph-b')], [1, 'Second edit beside a new note.'], 'Cancel sends nothing');
  // Leaving the paper's pages from the sidebar asks the reader to save
  // first and stays, text and editor open, when it cannot.
  await openNotes();
  await startEdit('second-paragraph-b', 'Kept by the navigation guard.');
  edits.length = 0; editFails = true;
  const ways = [page.locator('.task-link').first(), page.locator('.library-link'), page.locator('.git-link')];
  for (const [index, way] of ways.entries()) {
    await way.click();
    await expect.poll(() => edits.length).toBe(index + 1);
    await expect(sheet.getByRole('alert')).toContainText('refused to save this edit');
    await expect(editBox).toHaveValue('Kept by the navigation guard.');
    await expect(readerFrame).toBeVisible();
  }
  // A second way out clicked while the first one's save is still running
  // waits for it: it does not leave over the edit, and stays when it fails.
  let releaseHeld; editHold = new Promise(resolve => { releaseHeld = resolve; });
  await ways[2].click();
  await expect.poll(() => edits.length).toBe(4);
  await ways[0].click();
  await expect(readerFrame).toBeVisible();
  releaseHeld(); editHold = null;
  await expect(sheet.getByRole('alert')).toContainText('refused to save this edit');
  await expect(editBox).toHaveValue('Kept by the navigation guard.');
  await expect(readerFrame).toBeVisible();
  await expect(ways[0]).not.toHaveAttribute('aria-current', 'page');
  assert.equal(edits.length, 4, 'the held save was not sent twice');
  // Once the save goes through, the same click leaves with the edit stored.
  editFails = false;
  await ways[0].click();
  await expect(readerFrame).toHaveCount(0);
  await expect(ways[0]).toHaveAttribute('aria-current', 'page');
  assert.deepEqual([edits.length, comment('second-paragraph-b')], [5, 'Kept by the navigation guard.']);
  await page.locator('.manuscript-link').click();
  await htmlMode.click();
  await openNotes();
  await startEdit('second-paragraph', 'Stored on the way to the library.');
  await ways[1].click();
  await expect(readerFrame).toHaveCount(0);
  await expect(ways[1]).toHaveAttribute('aria-current', 'page');
  assert.deepEqual([edits.length, comment('second-paragraph')], [6, 'Stored on the way to the library.']);
  // A slow save that succeeds is sent once, and the last way out clicked
  // while it ran is where the reader goes: for an edit, then for a new note.
  await page.locator('.manuscript-link').click();
  await htmlMode.click();
  await openNotes();
  await startEdit('second-paragraph-b', 'Held edit that succeeds.');
  editHold = new Promise(resolve => { releaseHeld = resolve; });
  await ways[2].click();
  await expect.poll(() => edits.length).toBe(7);
  await ways[0].click();
  await expect(readerFrame).toBeVisible();
  releaseHeld(); editHold = null;
  await expect(ways[0]).toHaveAttribute('aria-current', 'page');
  await expect(readerFrame).toHaveCount(0);
  await expect(page.locator('.git-workspace')).toHaveCount(0);
  assert.deepEqual([edits.length, comment('second-paragraph-b')], [7, 'Held edit that succeeds.']);
  await page.locator('.manuscript-link').click();
  await htmlMode.click();
  await tapWithNote('exact');
  await newBox.fill('Held new note that succeeds.');
  posted.length = 0;
  let releaseNote; saveHold = new Promise(resolve => { releaseNote = resolve; });
  await ways[2].click();
  await expect.poll(() => posted.length).toBe(1);
  await ways[0].click();
  await expect(readerFrame).toBeVisible();
  releaseNote(); saveHold = null;
  await expect(ways[0]).toHaveAttribute('aria-current', 'page');
  await expect(readerFrame).toHaveCount(0);
  await expect(page.locator('.git-workspace')).toHaveCount(0);
  await page.waitForTimeout(500);
  assert.deepEqual([posted.length, edits.length, notes.filter(note => note.comment === 'Held new note that succeeds.').length], [1, 7, 1], 'one request, one note');
  notes = notes.filter(note => note.comment !== 'Held new note that succeeds.');
  await page.locator('.manuscript-link').click();
  await page.reload();
  await htmlMode.click();
  // Every other way out of the reader saves its text first as well, and
  // stays with the text and the error when that fails: the mode switch by
  // mouse and by keyboard, Changes, and the command palette's pages.
  await openNotes();
  await startEdit('second-paragraph', 'Kept through every way out.');
  edits.length = 0; posted.length = 0; editFails = true;
  const palette = async command => {
    await page.keyboard.press('ControlOrMeta+k');
    const dialog = page.locator('dialog[data-command-palette="true"]');
    await dialog.locator('input').fill(command);
    await expect(dialog.getByText(command, { exact: true }).first()).toBeVisible();
    await page.keyboard.press('Enter');
  };
  const outs = [() => pdfMode.click(), () => pdfMode.press('Enter'), () => page.locator('.pdf-modes button[aria-label="Changes"]').click(),
    () => palette('Open Library'), () => palette('Open My notes')];
  for (const [index, out] of outs.entries()) {
    await out();
    await expect.poll(() => edits.length).toBe(index + 1);
    await expect(sheet.getByRole('alert')).toContainText('refused to save this edit');
    await expect(editBox).toHaveValue('Kept through every way out.');
    await expect(readerFrame).toBeVisible();
    await page.waitForTimeout(150);
    assert.equal(edits.length, index + 1, 'each way out sends the edit once');
  }
  // The same ways out leave once the save goes through, sending it once.
  editFails = false;
  await pdfMode.press('Enter');
  await expect(pdfText).toBeVisible();
  await expect(readerFrame).toHaveCount(0);
  assert.deepEqual([edits.length, comment('second-paragraph')], [outs.length + 1, 'Kept through every way out.']);
  await htmlMode.click();
  await startNote();
  await page.keyboard.type('A new note saved by the palette.');
  await palette('Open Library');
  await expect(page.locator('.library-link')).toHaveAttribute('aria-current', 'page');
  await expect(readerFrame).toHaveCount(0);
  assert.deepEqual([posted.length, notes.filter(note => note.comment === 'A new note saved by the palette.').length], [1, 1]);
  notes = notes.filter(note => note.comment !== 'A new note saved by the palette.');
  // "View in PDF" goes to the note whose tag was selected, not to another
  // note on the same source lines; a note with no place on the PDF opens
  // the PDF without selecting a neighbour.
  const keptNotes = notes;
  const onPage = (id, pageIndex, quote, line = 21) => ({ ...placed(id, line, quote), page: pageIndex, rect: [0.2, 0.35, 0.47, 0.39], rects: [[0.2, 0.35, 0.47, 0.39]] });
  notes = [onPage('pdf-first', 0, 'distinctive longer paragraph'), onPage('pdf-second', 1, 'own quote and anchor'), placed('html-only', 21, 'has its'),
    { ...placed('point', 8, 'A paragraph long ‸ enough to anchor'), kind: 'point' },
    { ...onPage('review', 0, 'complete results', 30), aiReview: { agent: 'codex', taskId: 'review', sourceId: 'original' } }];
  await page.locator('.manuscript-link').click();
  await page.reload();
  await htmlMode.click();
  await reader.locator('.papilot-note-tag[data-note="pdf-second"]').click();
  await expect(sheet.locator('.html-reading-existing li.active')).toContainText('Shared line.');
  await expect(sheet.locator('.html-reading-existing li')).toHaveCount(1);
  await expect(sheet.getByRole('button', { name: 'Edit note 2', exact: true })).toBeVisible();
  const htmlCard = await cardAppearance(sheet);
  await viewInPdf.click();
  await expect(page.locator('.pdf-view .note-tag.active')).toHaveAttribute('data-note', 'pdf-second');
  await expect(page.locator('.pdf-view .note-tag.active')).toHaveCount(1);
  assert.deepEqual(htmlCard, await cardAppearance(popup), 'the same note has the PDF popover and primary action in HTML');
  await page.keyboard.press('Escape');
  await htmlMode.click();
  // Sending from the editor saves before including the note. A failed save
  // leaves its draft open, while a successful send closes the card as in PDF.
  await reader.locator('mark[data-papilot-note-id="pdf-second"]').click();
  await expect(sheet.locator('.html-reading-existing li')).toHaveCount(1);
  await sheet.getByRole('button', { name: 'Edit note 2', exact: true }).click();
  await editBox.fill('Send the updated note.');
  const include = sheet.getByRole('button', { name: 'Include note 2 in this task', exact: true });
  editFails = true;
  await include.click();
  await expect(sheet.getByRole('alert')).toContainText('refused to save this edit');
  await expect(editBox).toHaveValue('Send the updated note.');
  await expect(include).toHaveAttribute('aria-pressed', 'false');
  editFails = false;
  await include.click();
  await expect(sheet).toHaveCount(0);
  assert.equal(comment('pdf-second'), 'Send the updated note.');
  await tag('pdf-second').click();
  await expect(include).toHaveAttribute('aria-pressed', 'true');
  await include.click();
  await expect(include).toHaveAttribute('aria-pressed', 'false');
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await expect(reader.locator('#exact mark[data-pin]')).toHaveText('enough');
  await expect(tag('review')).toHaveAttribute('data-review', '');
  const reviewMark = reader.locator('#results-text mark.papilot-note-review');
  const reviewCard = page.locator('.html-note-card.pdf-suggestion');
  // A suggestion opens under Select. It must not intercept a marking tool
  // on a different word in the same paragraph.
  await htmlNote.click();
  await reader.locator('#results-text').click({ position: { x: 8, y: 6 } });
  await expect(newBox).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await htmlTools.getByRole('button', { name: 'Select', exact: true }).click();
  await reviewMark.click();
  await expect(reviewCard.locator('.pdf-note-origin')).toHaveText('Codex');
  await reviewCard.locator('.pdf-note-edit-control').click();
  const reviewEditor = reviewCard.getByRole('textbox');
  await reviewEditor.fill('Clarify the comparison.');
  editFails = true;
  await reviewEditor.press('Escape');
  await expect(reviewCard.getByRole('alert')).toContainText('refused to save this edit');
  await expect(reviewEditor).toHaveValue('Clarify the comparison.');
  editFails = false;
  await reviewEditor.press('Escape');
  await expect(reviewCard).toHaveCount(0);
  assert.equal(comment('review'), 'Clarify the comparison.');
  await reviewMark.click();
  await reviewCard.getByRole('button', { name: 'View in PDF', exact: true }).click();
  await expect(page.locator('.pdf-view .note-tag.active')).toHaveAttribute('data-note', 'review');
  await page.keyboard.press('Escape');
  await htmlMode.click();
  await reader.locator('.papilot-note-tag[data-note="html-only"]').click();
  await expect(sheet).toBeVisible();
  await viewInPdf.click();
  await expect(pdfText).toBeVisible();
  await expect(readerFrame).toHaveCount(0);
  await page.waitForTimeout(300);
  await expect(page.locator('.pdf-view .note-tag.active')).toHaveCount(0);
  notes = keptNotes;
  await page.reload();
  await htmlMode.click();
  // A long selection inside one long bibliography entry is stored whole
  // behind its citation key; a short one still quotes the entry.
  const entryText = await reader.locator('#bib\\.smith2020').evaluate(element => element.textContent);
  // Offsets into the entry's text, whatever marks have split it into.
  const selectIn = (id, from, to) => reader.locator(id).evaluate((element, [start, end]) => {
    element.scrollIntoView({ block: 'start' });
    const doc = element.ownerDocument, walker = doc.createTreeWalker(element, 4), range = doc.createRange();
    for (let at = 0, node = walker.nextNode(); node; at += node.length, node = walker.nextNode()) {
      if (start >= at && start <= at + node.length) range.setStart(node, start - at);
      if (end >= at && end <= at + node.length) { range.setEnd(node, end - at); break; }
    }
    const selection = element.ownerDocument.getSelection(); selection.removeAllRanges(); selection.addRange(range);
    element.ownerDocument.dispatchEvent(new Event('selectionchange'));
  }, [from, to]);
  const saveSelection = async text => {
    await page.getByRole('button', { name: 'Add note', exact: true }).click();
    await sheet.getByRole('textbox').fill(text);
    posted.length = 0;
    await sheet.getByRole('button', { name: 'Save', exact: true }).click();
    await expect.poll(() => posted.length).toBe(1);
    await expect(sheet).toHaveCount(0);
  };
  assert.ok(entryText.length > 1100);
  await selectIn('#bib\\.smith2020', 4, 733);
  await saveSelection('About this stretch of the entry.');
  assert.deepEqual([posted[0].quote, posted[0].anchorPrecision], [`[@smith2020] ${entryText.slice(4, 733)}`, 'bib'], 'all 729 selected characters follow the key');
  await selectIn('#bib\\.smith2020', 4, 30);
  await saveSelection('About the whole entry.');
  assert.equal(posted[0].quote, `[@smith2020] ${entryText.slice(0, 500)}`, 'a short selection still quotes its entry');
  notes = notes.filter(note => !note.comment.startsWith('About '));
  await page.reload();
  await htmlMode.click();
  // A selection longer than a derived quote's cap is stored whole, with offsets that cover it.
  assert.ok(longSelection.length > 700);
  await htmlMode.click();
  await reader.locator('#long').evaluate(element => {
    const range = element.ownerDocument.createRange(); range.selectNodeContents(element);
    const selection = element.ownerDocument.getSelection(); selection.removeAllRanges(); selection.addRange(range);
    element.ownerDocument.dispatchEvent(new Event('selectionchange'));
  });
  await page.getByRole('button', { name: 'Add note', exact: true }).click();
  await sheet.getByRole('textbox').fill('Keep every selected sentence.');
  posted.length = 0;
  await sheet.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => posted.length).toBe(1);
  assert.equal(posted[0].quote, longSelection, 'the last selected sentences are not cut off');
  assert.deepEqual([posted[0].textSpan.start, posted[0].textSpan.end], [0, longSelection.length]);
  notes = notes.filter(note => note.quote !== longSelection);
  // A ready conversion's document that was matched against other sources
  // (fetched while they differed) is loaded again once under the same
  // address, so new notes name the current version; it is not asked for
  // over and over when it keeps coming back that way.
  await pdfMode.click();
  await expect(pdfText).toBeVisible();
  otherSources = 1; servedDocuments = 0;
  await htmlMode.click();
  await expect.poll(() => servedDocuments).toBe(2);
  await expect(reader.locator('html')).toHaveAttribute('data-papilot-sources', 'html');
  await reader.locator('#exact').evaluate(element => {
    const range = element.ownerDocument.createRange(); range.selectNodeContents(element);
    const selection = element.ownerDocument.getSelection(); selection.removeAllRanges(); selection.addRange(range);
    element.ownerDocument.dispatchEvent(new Event('selectionchange'));
  });
  await saveSelection('Made on the reloaded document.');
  assert.deepEqual([posted[0].htmlKey, posted[0].htmlSources], ['html', 'html']);
  notes = notes.filter(note => note.comment !== 'Made on the reloaded document.');
  await pdfMode.click();
  await expect(pdfText).toBeVisible();
  otherSources = 5; servedDocuments = 0;
  await htmlMode.click();
  await expect(reader.locator('#exact')).toBeVisible();
  await page.waitForTimeout(1200);
  assert.equal(servedDocuments, 2, 'a document that stays out of step is reloaded once, not in a loop');
  otherSources = 0;
  // A selection running from one passage into the next is the same note
  // whichever end it was dragged from: its lines take in both passages and
  // it carries no offsets inside one of them.
  await page.reload();
  await htmlMode.click();
  await expect(reader.locator('#exact')).toBeVisible();
  const across = backward => reader.locator('#exact').evaluate((first, reversed) => {
    const doc = first.ownerDocument, second = doc.querySelector('#first'), selection = doc.getSelection();
    const start = [first.firstChild, 12], end = [second.firstChild, 11];
    selection.removeAllRanges();
    if (reversed) selection.setBaseAndExtent(end[0], end[1], start[0], start[1]); else selection.setBaseAndExtent(start[0], start[1], end[0], end[1]);
    doc.dispatchEvent(new Event('selectionchange'));
  }, backward);
  const crossed = [];
  for (const backward of [false, true]) {
    await across(backward);
    await saveSelection(backward ? 'Dragged backward.' : 'Dragged forward.');
    crossed.push({ quote: posted[0].quote, source: posted[0].source, textSpan: posted[0].textSpan ?? null });
    notes = notes.filter(note => !note.comment.startsWith('Dragged '));
    await page.reload();
    await htmlMode.click();
    await expect(reader.locator('#exact')).toBeVisible();
  }
  assert.deepEqual(crossed[0], crossed[1], 'forward and backward selections store the same note');
  assert.deepEqual([crossed[0].source, crossed[0].textSpan], [{ file: 'main.tex', lines: [8, 21] }, null]);
  assert.match(crossed[0].quote, /^long enough to anchor against the source text here\.\s+First short$/);
  // The Delete key on such a selection stores the same lines, from either end.
  for (const backward of [false, true]) {
    await across(backward);
    posted.length = 0;
    await page.waitForTimeout(350);
    await reader.locator('body').press('d');
    await expect.poll(() => posted.length).toBe(1);
    assert.deepEqual([posted[0].kind, posted[0].source, posted[0].textSpan ?? null, posted[0].quote], ['delete', { file: 'main.tex', lines: [8, 21] }, null, crossed[0].quote]);
    notes = notes.filter(note => note.kind !== 'delete');
    await page.reload();
    await htmlMode.click();
    await expect(reader.locator('#exact')).toBeVisible();
  }
  // A marking tool acts on a dragged selection once, when the button is let
  // go: a pause while dragging must not save the words so far, and what
  // follows the release must not save the selection again.
  await page.reload();
  await htmlMode.click();
  await expect(reader.locator('#results-text')).toBeVisible();
  await htmlTools.getByRole('button', { name: 'Delete', exact: true }).click();
  const selectWords = (to, kind) => reader.locator('#results-text').evaluate((element, [end, event]) => {
    const doc = element.ownerDocument, range = doc.createRange(), view = doc.defaultView;
    if (event) doc.body.dispatchEvent(new view.PointerEvent(event, { bubbles: true, pointerType: event.startsWith('touch') ? 'touch' : 'mouse', button: 0, buttons: 1 }));
    range.setStart(element.firstChild, 0); range.setEnd(element.firstChild, end);
    const selection = doc.getSelection(); selection.removeAllRanges(); selection.addRange(range);
    doc.dispatchEvent(new Event('selectionchange'));
  }, [to, kind]);
  const fire = (type, init) => reader.locator('body').evaluate((body, [name, options]) => {
    const view = body.ownerDocument.defaultView;
    body.dispatchEvent(name.startsWith('pointer') ? new view.PointerEvent(name, { bubbles: true, ...options }) : new Event(name, { bubbles: true }));
  }, [type, init]);
  posted.length = 0;
  await selectWords(7, 'pointerdown');
  await page.waitForTimeout(450);
  await selectWords(16);
  await page.waitForTimeout(450);
  assert.equal(posted.length, 0, 'nothing is saved while the selection is still being dragged out');
  await fire('pointerup', { pointerType: 'mouse', button: 0 });
  await expect.poll(() => posted.length).toBe(1);
  assert.deepEqual([posted[0].kind, posted[0].quote], ['delete', 'Here we describe']);
  await fire('touchend');
  await fire('selectionchange');
  await page.waitForTimeout(600);
  assert.equal(posted.length, 1, 'the same selection is not saved again');
  // On a touch screen the selection's handles can still be dragged, so the
  // tool waits behind the floating button.
  notes = notes.filter(note => note.kind !== 'delete');
  await page.reload();
  await htmlMode.click();
  await htmlTools.getByRole('button', { name: 'Delete', exact: true }).click();
  posted.length = 0;
  await fire('pointerdown', { pointerType: 'touch', button: 0 });
  await selectWords(7);
  await page.waitForTimeout(450);
  await selectWords(16);
  await fire('touchend');
  await page.waitForTimeout(600);
  assert.equal(posted.length, 0, 'a touch selection is not saved by itself');
  await page.locator('.html-reading-add').click();
  await expect.poll(() => posted.length).toBe(1);
  assert.deepEqual([posted[0].kind, posted[0].quote], ['delete', 'Here we describe']);
  notes = notes.filter(note => note.kind !== 'delete');
  await page.reload();
  await htmlMode.click();
  // On a phone a note's tag sits in the page margin beside a converted list
  // item instead of widening the page past the screen, the header stays one
  // row, and a wide table scrolls in place from its first column even at
  // the largest text size.
  notes = [...notes, placed('first-column', 75, 'Column 1 value')];
  const phone = await browser.newPage({ locale: 'en-US', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  phone.on('pageerror', error => errors.push(error.message));
  await phone.route('**/api/**', routeApi);
  await phone.goto(origin);
  // The phone opens on the queued task; go to the paper itself.
  await phone.getByRole('button', { name: 'Manuscript', exact: true }).click();
  await phone.getByRole('group', { name: 'Manuscript view' }).getByRole('button', { name: 'PDF', exact: true }).click();
  await phone.locator('.pdf-modes button[aria-label="HTML"]').click();
  const phoneReader = phone.frameLocator('.html-reading-frame');
  const phoneCard = phone.getByRole('dialog', { name: 'Annotate', exact: true });
  await expect(phoneReader.locator('#annotated-item')).toHaveAttribute('data-papilot-note-ids', 'list-item');
  await phoneReader.locator('#annotated-item').scrollIntoViewIfNeeded();
  for (const width of [430, 390, 360, 320]) {
    await phone.setViewportSize({ width, height: 844 });
    const fits = async size => {
      const [scroll, client, itemRight, tagLeft, tagRight] = await phoneReader.locator('#annotated-item').evaluate(item => {
        const root = item.ownerDocument.documentElement, tag = root.querySelector('.papilot-note-tag[data-note="list-item"]').getBoundingClientRect();
        return [root.scrollWidth, root.clientWidth, Math.max(...[...item.getClientRects()].map(rect => rect.right)), tag.left, tag.right];
      });
      assert.ok(scroll <= client, `the reading column fits a ${width}px screen at ${size} (${scroll}/${client})`);
      assert.ok(itemRight <= client, `the annotated item stays inside a ${width}px screen at ${size} (${itemRight}/${client})`);
      assert.ok(tagLeft >= 0 && tagRight <= client, `its tag stays inside a ${width}px screen at ${size} (${tagLeft}-${tagRight}/${client})`);
    };
    await fits('100%');
    assert.ok((await phone.locator('.html-reading .pdf-toolbar').boundingBox()).height <= 48, `the header is one row at ${width}px`);
    if (width !== 390 && width !== 320) continue;
    const phoneSize = phone.locator('.html-reading').getByRole('button', { name: 'Text size', exact: true }).filter({ visible: true }).first();
    await phoneSize.click();
    await phone.getByRole('menuitemradio', { name: '180%', exact: true }).click();
    await fits('180%');
    const [boxLeft, boxRight, tableLeft, tableWidth, boxWidth, client] = await phoneReader.locator('#wide-table .papilot-scroll').evaluate(box => {
      box.scrollIntoView({ block: 'center' });
      const rect = box.getBoundingClientRect();
      return [rect.left, rect.right, box.firstElementChild.getBoundingClientRect().left, box.scrollWidth, box.clientWidth, box.ownerDocument.documentElement.clientWidth];
    });
    assert.ok(tableWidth > boxWidth, `the table is wider than a ${width}px screen and scrolls in place (${tableWidth}/${boxWidth})`);
    assert.ok(boxLeft >= 0 && boxRight <= client && tableLeft >= boxLeft, `its first column is reachable at ${width}px (${tableLeft}/${boxLeft}-${boxRight}/${client})`);
    if (width === 390) await phone.screenshot({ path: 'test-results/html-reading-wide-table-mobile.png' });
    // The margin tag stays available after its mark scrolls off the left edge.
    await phoneReader.locator('#wide-table .papilot-scroll').evaluate(box => { box.scrollLeft = box.scrollWidth; });
    assert.ok(await phoneReader.locator('#wide-table mark').first().evaluate(mark => mark.getBoundingClientRect().right < 0));
    const columnTag = phoneReader.locator('.papilot-note-tag[data-note="first-column"]');
    await columnTag.tap();
    await expect(phoneCard).toBeInViewport({ ratio: 1 });
    await columnTag.tap();
    await expect(phoneCard).toHaveCount(0);
    await phoneReader.locator('#wide-table .papilot-scroll').evaluate(box => { box.scrollLeft = 0; });
    await phoneSize.click();
    await phone.getByRole('menuitemradio', { name: '100%', exact: true }).click();
    await phoneReader.locator('#annotated-item').scrollIntoViewIfNeeded();
  }
  await phone.screenshot({ path: 'test-results/html-reading-list-badge-mobile.png' });
  await phoneReader.locator('.papilot-note-tag[data-note="list-item"]').tap();
  await expect(phoneCard.locator('.html-reading-existing li')).toHaveCount(1);
  await checkNoteCard(phoneCard);
  const phoneRail = phone.getByRole('toolbar', { name: 'Marking tools' });
  await expect(phoneRail).toBeVisible();
  assert.deepEqual(await cardAppearance(phoneCard), phonePdfCard, 'narrow screens retain the PDF controls');
  await phone.screenshot({ path: 'test-results/html-reading-note-mobile.png', animations: 'disabled' });
  await phoneCard.locator('.pdf-note-edit-control').tap();
  await expect(phoneCard.getByRole('textbox')).toBeFocused();
  await expect(phoneCard.locator('.pdf-note-tools .note-send')).toBeVisible();
  await expect(phoneRail).toBeVisible();
  await phone.close();
  await pdfMode.click();
  await expect(pdfText).toBeVisible();
  // Notes still waiting for a place on the PDF are not PDF notes to export;
  // a real mark on the first page is.
  const exportWithNotes = page.getByRole('menuitem', { name: 'Export PDF with notes', exact: true });
  await page.getByRole('button', { name: 'Share', exact: true }).click();
  await expect(exportWithNotes).toBeDisabled();
  await page.keyboard.press('Escape');
  notes = [...notes, { ...notes[0], id: 'first-page-mark', rect: [0.12, 0.14, 0.45, 0.17], rects: [[0.12, 0.14, 0.45, 0.17]], source: null }];
  await page.reload();
  await pdfText.waitFor();
  await page.getByRole('button', { name: 'Share', exact: true }).click();
  await expect(exportWithNotes).toBeEnabled();
  await page.keyboard.press('Escape');
  // Two root documents whose PDFs both failed to build share no build key:
  // switching from one to the other still shows and polls the new one.
  htmlState = (retry, document) => ({ status: 'ready', key: document === 'b.tex' ? 'html-b' : 'html-a', document });
  htmlBody = '<!DOCTYPE html><p id="document-text">A root document.</p>';
  // With no PDF at all a note is still shown from New task by its number,
  // in the HTML reader, as it is from the note library.
  const unbuilt = [{ id: 'unbuilt', projectId: 'paper', key: 'html-a', page: 0, rect: [0, 0, 1, 0.001], quote: 'A root document.', comment: 'Made without a PDF.', anchorPrecision: 'exact', source: { file: 'a.tex', lines: [1, 1] }, createdAt: 1 }];
  htmlBody = '<!DOCTYPE html><p id="document-text" data-papilot-file="a.tex" data-papilot-lines="1-1" data-papilot-kind="para">A root document.</p>';
  rootDocument = { name: 'a.tex', pending: true, notes: unbuilt };
  // The changed sources' diffs are read when the files change, not each
  // time the page around the reader renders; all of them are read.
  git.files = Array.from({ length: 21 }, (_, index) => ({ path: `part-${index + 1}.tex`, status: 'M', unstaged: true }));
  await page.reload();
  await htmlMode.click();
  await expect(reader.locator('#document-text')).toBeVisible();
  await expect.poll(() => new Set(diffRequests).size).toBe(21);
  await page.waitForTimeout(500);
  const diffsRead = diffRequests.length;
  await page.getByPlaceholder('Describe the revision').first().pressSequentially('typing here', { delay: 20 });
  await page.waitForTimeout(500);
  assert.equal(diffRequests.length, diffsRead, 'typing in New task does not read the diffs again');
  await page.getByPlaceholder('Describe the revision').first().fill('');
  git.files = [];
  await reader.locator('.papilot-note-tag[data-note="unbuilt"]').click();
  await page.getByRole('dialog', { name: 'Annotate', exact: true }).getByRole('button', { name: 'Include note 1 in this task', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(reader.locator('.papilot-note-tag[data-note="unbuilt"][data-active]')).toHaveCount(0);
  const showNote = page.getByRole('button', { name: 'Show note 1 on the page', exact: true }).filter({ visible: true }).first();
  await expect(showNote).toBeEnabled();
  await showNote.click();
  await expect(reader.locator('.papilot-note-tag[data-note="unbuilt"]')).toHaveAttribute('data-active', /.*/);
  assert.equal(htmlDocuments.at(-1), 'a.tex');
  await expect(readerFrame).toHaveAttribute('src', /key=html-a$/);
  // The paper's next read names the other document.
  rootDocument = { name: 'b.tex', pending: false, notes: [] };
  await expect(readerFrame).toHaveAttribute('src', /key=html-b$/);
  assert.equal(htmlDocuments.at(-1), 'b.tex');
  rootDocument = null;
  assert.deepEqual(errors, []);
  console.log('PASS: Continuous marking, groups, undo, persistence, direct text/region note selection, text dragging through highlights, grouped messages, grouped/individual stamps, mobile marking, and HTML reading retry, failed saves, anchor precision, shared-line placement, long selections and ones across passages, one save per finished selection, notes refused on an outdated document, margin tags, a document that fails to arrive or arrives slowly or in parts, a change of root document without a PDF, phone layout and wide tables, pending edits, guarded ways out of the reader and View in PDF on the selected note.');
} finally { await browser.close(); await server.close(); }
