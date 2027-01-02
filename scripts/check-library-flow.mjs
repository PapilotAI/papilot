// Built workspace and real Papilot HTTP routes, repository files and library
// databases. Only identifier services, host tool detection and agents are inert.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { chromium, expect } from './playwright.mjs';
import { dragPdfText } from './pdf-selection-fixture.mjs';
import { readyRequirements } from './required-tools-fixture.mjs';
import { isZoteroItem } from '../desktop/zotero-link.ts';

// The renderer and Electron's dedicated open-item handler share this rule.
for (const part of ['library', 'groups/42']) {
  const item = 'zotero://select/' + part + '/items/K5E26Y7A';
  assert.ok(isZoteroItem(item));
  for (const url of [item + '?command=run', item + '/..', item + '#', item + '\n', item.replace('select', 'open-pdf'), item.replace('select', 'select@other')]) {
    assert.equal(isZoteroItem(url), false);
  }
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-library-flow-'));
const data = path.join(temp, 'data');
process.env.PAPILOT_DATA = data;
process.env.PAPILOT_PORT = '0';
delete process.env.PAPILOT_DESKTOP;
fs.mkdirSync(data);
const shots = process.env.PAPILOT_INTERFACE_SHOTS || 'test-results';
fs.mkdirSync(shots, { recursive: true });
const [{ Store }, { Workspace }, { Manuscripts }, { buildApp, gitQueue }, { AGENT_IDS }, { Library },
  { ReviewSnapshots }, { extractPdfAnnotations }, { Updates }] = await Promise.all([
  import('../src/server/store.ts'), import('../src/server/workspace.ts'), import('../src/server/manuscript.ts'),
  import('../src/server/app.ts'), import('../src/shared.ts'), import('../src/server/library.ts'),
  import('../src/server/review-snapshot.ts'), import('../src/server/annotated-pdf.ts'), import('../src/server/updates.ts'),
]);
const title = 'Field observations of coastal birds', quote = 'Sampling reduced uncertainty in winter counts.';
const doi = '10.1000/coasts', arxiv = '2401.12345';
const preprint = 'A preliminary coastal census';
const lookups = [], errors = [];
const { version } = JSON.parse(fs.readFileSync('package.json', 'utf8'));
class InertAgent extends EventEmitter { ready = false; close() {} }

async function start() {
  const store = new Store(path.join(data, 'state.sqlite3')), manuscripts = new Manuscripts();
  const noReview = async () => { throw new Error('Unexpected review'); };
  const workspace = new Workspace(store, new InertAgent(), noReview,
    Object.fromEntries(AGENT_IDS.filter(id => id !== 'codex').map(id => [id, new InertAgent()])));
  const snapshots = new ReviewSnapshots();
  const library = new Library(path.join(data, 'library'), {
    snapshots, findZotero: () => null, lookup: async () => [{ address: '8.8.8.8' }],
    fetch: async url => {
      lookups.push(url);
      if (decodeURIComponent(url).includes(doi)) return new Response('@article{c,title={' + title + '},author={Reed, May},year={2024}}');
      if (url.includes(arxiv)) return new Response('@misc{p,title={' + preprint + '},author={Reed, May},year={2023}}');
      return new Response('', { status: 404 });
    },
  });
  const listener = { kind: 'local', port: 0, publicOrigin: '', owner: '' };
  const updates = new Updates({ root: process.cwd(), data, version, port: 0, supported: false,
    busy: () => false, shutdown() {}, latest: async () => version });
  const server = await buildApp({ store, workspace, manuscripts, listener, csrf: 'library-flow', serialGit: gitQueue(),
    dist: path.resolve('dist'), version, connectReview: noReview, library, updates,
    systemRequirements: async () => readyRequirements, referenceChecker: {
      lookup: (_inputs, start) => {
        if (start) errors.push('Unexpected online bibliography check');
        return { checks: {}, pending: 0 };
      },
    } });
  const origin = await server.listen({ host: '127.0.0.1', port: 0 });
  listener.port = server.server.address().port;
  return { store, origin, manuscripts, async close() {
    await server.close();
    updates.close(); workspace.close();
    for (const paper of store.projects()) {
      await expect.poll(() => manuscripts.cachedBuild(paper.id)?.status, { timeout: 60000 }).not.toBe('building');
    }
    await manuscripts.stop();
    await library.idle(); library.stop(); await snapshots.stop();
    store.close();
  } };
}

const paperFiles = new Map();
function paper(id, name, source, bibliography, contents) {
  const root = path.join(temp, id);
  fs.mkdirSync(root);
  execFileSync('git', ['init', '-q'], { cwd: root });
  const main = path.join(root, id.startsWith('latex') ? 'main.tex' : 'main.typ'), bib = path.join(root, bibliography);
  for (const [file, text] of [[main, source], [bib, contents]]) {
    fs.writeFileSync(file, text);
    paperFiles.set(file, Buffer.from(text));
  }
  app.store.saveProject({ id, name, path: root, createdAt: paperFiles.size });
  return bib;
}
function unchanged() {
  for (const [file, bytes] of paperFiles) assert.deepEqual(fs.readFileSync(file), bytes, file);
}
function appended(file, key, type = 'article', fields = [title, doi, 'Estuary Journal']) {
  const before = paperFiles.get(file), after = fs.readFileSync(file);
  assert.deepEqual(after.subarray(0, before.length), before);
  const added = after.subarray(before.length).toString();
  assert.match(added, new RegExp('^\\s*@' + type + '\\{' + key + ',[^@]+\\}\\s*$'));
  for (const text of fields) assert.ok(added.includes(text), added);
  paperFiles.set(file, after);
  unchanged();
}

async function pdf(name, shift = 0, heading = title) {
  const doc = await PDFDocument.create(), sheet = doc.addPage([600, 800]);
  sheet.drawText(heading, { x: 60, y: 740, size: 22 });
  sheet.drawText('May Reed', { x: 60, y: 700, size: 13 });
  sheet.drawText(quote, { x: 60, y: 640 - shift, size: 16 });
  sheet.drawRectangle({ x: 80, y: 450, width: 180, height: 55 });
  const buffer = Buffer.from(await doc.save());
  return { name, buffer, mimeType: 'application/pdf' };
}
function original(file) {
  const hash = createHash('sha256').update(file.buffer).digest('hex');
  const stored = path.join(data, 'library', 'files', hash + '.pdf');
  assert.ok(fs.existsSync(stored), 'Library deleted ' + file.name);
  assert.deepEqual(fs.readFileSync(stored), file.buffer);
}

let app, browser, page;
const button = (name, root = page) => root.getByRole('button', { name, exact: true });
const dialog = () => page.locator('dialog[open]');
const shot = name => page.screenshot({ path: shots + '/library-flow-' + name + '.png', animations: 'disabled' });
const row = name => page.locator('.library-item').filter({ hasText: name });
const detail = () => page.locator('h2.library-work-title');
const filters = () => page.locator('.reference-menu button[aria-haspopup]');
const filterBy = async name => {
  await filters().click();
  await page.getByRole('menuitemradio', { name, exact: true }).click();
};
const papers = () => page.locator('.item-fields>div').filter({ has: page.getByText('Papers', { exact: true }) });
const addToPaper = async name => { await button('Add to a paper').click(); await page.getByRole('menuitem', { name, exact: true }).click(); };
const workNote = text => page.locator('.work-notes button').filter({ hasText: text });
const library = () => page.locator('.sidebar .library-link').click();
async function open() {
  page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
  page.setDefaultTimeout(20000);
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    localStorage.setItem('papilot:language', 'en');
    localStorage.setItem('papilot:project', 'latex');
  });
  await page.route('**/*', route => {
    if (new URL(route.request().url()).origin === app.origin) return route.continue();
    errors.push('Unexpected browser request to ' + route.request().url());
    return route.abort();
  });
  await page.goto(app.origin);
}
async function choose(name, file, root = page) {
  const pending = page.waitForEvent('filechooser');
  await button(name, root).click();
  await (await pending).setFiles(file);
}
// Only the title and author of a PDF go out, never the name of its file or
// the text of its page.
function searched(heading) {
  const urls = lookups.splice(0).slice(heading === title ? 2 : 0).map(url => decodeURIComponent(url.replaceAll('+', ' ')).toLowerCase());
  assert.ok(urls.length);
  for (const url of urls) {
    assert.ok(url.includes(heading.toLowerCase()), url);
    assert.doesNotMatch(url, /coast\.|unidentified|\.pdf/);
    assert.ok(!url.includes(quote.toLowerCase().slice(0, 20)), url);
  }
}
async function fromPdfs(file) {
  await button('Add work').click();
  const pending = page.waitForEvent('filechooser');
  await page.getByRole('menuitem', { name: 'From PDFs…' }).click();
  await (await pending).setFiles(file);
}
async function add(text, expected, revised) {
  await button('Add work').click();
  await page.getByRole('menuitem', { name: 'From BibTeX…' }).click();
  const input = dialog().getByLabel('DOI, arXiv ID or BibTeX');
  await input.fill(text); await input.press('Control+Enter');
  await expect(dialog().locator('.work-summary')).toContainText(expected);
  if (revised) {
    await button('Back', dialog()).click();
    await expect(input).toHaveValue(text);
    await input.fill(text.replace(expected, revised));
    await button('Look up', dialog()).click();
    expected = revised;
    await expect(dialog().locator('.work-summary')).toContainText(expected);
  }
  await expect(row(expected)).toHaveCount(0);
  await button('Add to Library', dialog()).click();
  await expect(detail()).toHaveText(expected);
}
async function action(name) {
  await button('More work actions').click();
  await page.getByRole('menuitem', { name }).click();
}
async function pick(name) {
  const picker = page.locator('.work-options input');
  await picker.fill(name);
  await picker.press('Enter');
}
async function collect(name) {
  await addToPaper('Collect for paper…');
  await dialog().locator('.work-picker').click();
  await pick(name);
  await button('Collect for this paper').click();
  await expect(button('Remove from ' + name)).toBeVisible();
  unchanged();
}

async function checkCitationPages() {
  // A page tag opens the citing manuscript, including from another paper.
  // Resolve the printed line against the actual PDF and SyncTeX map.
  if (spawnSync('pdflatex', ['--version']).status !== 0 || spawnSync('latexmk', ['-v']).status !== 0) return;
  const id = 'latex-pages', cwd = path.join(temp, id);
  paper(id, 'Shoreline study', '\\documentclass{article}\n\\begin{document}\nIntroduction.\\newpage\n\\section{Counts}\nWinter results \\cite{shore}.\n\\newpage\n\\section{Habitat}\nSummer results \\cite{shore}.\n\\bibliographystyle{plain}\n\\bibliography{refs}\n\\end{document}\n',
    'refs.bib', '@book{shore,title={Shoreline bird census},author={May Reed},year=2024,publisher={Field}}\n');
  execFileSync('git', ['add', '.'], { cwd, stdio: 'pipe' });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Paper'], { cwd });
  const build = await app.manuscripts.runBuild(id, cwd, { wait: true });
  assert.equal(build?.status, 'ready', build?.error ?? undefined);
  assert.equal(build.pages, 3);
  await open();
  await library();
  await page.getByRole('treeitem', { name: 'My Library' }).click();
  const cited = row('Shoreline bird census');
  await cited.getByRole('button', { name: /Open PDF.*Shoreline study.*Counts.*p\. 2/ }).click();
  await expect(page.locator('.page[data-page-number="2"] .problem-flash')).toBeInViewport();
  await expect(page.locator('.source-panel')).toHaveCount(0);
  await expect(page.locator('.page[data-page-number="2"] .textLayer')).toContainText('Winter results');
  await page.screenshot({ path: shots + '/library-flow-citation-pdf.png' });
  // The page still opens if the precise rectangle is unavailable, and
  // the previous reading position must not override the new destination.
  await page.locator('.sidebar .references-link').click();
  await page.setViewportSize({ width: 390, height: 800 });
  const lookup = url => url.pathname === '/api/projects/latex-pages/manuscript/source/place';
  await page.route(lookup, route => route.fulfill({ json: { place: null } }));
  const mapped = page.waitForResponse(response => lookup(new URL(response.url())));
  await cited.getByRole('button', { name: /Open PDF.*Habitat.*p\. 3/ }).press('Enter');
  const query = new URL((await mapped).url()).searchParams;
  assert.deepEqual(Object.fromEntries(query), { key: build.key, file: 'main.tex', start: '7', end: '8', near: '2' });
  await expect(page.locator('.page[data-page-number="3"]')).toBeInViewport({ ratio: 0.5 });
  await expect(page.locator('.page[data-page-number="3"] .textLayer')).toContainText('Summer results');
  await expect(page.locator('.problem-flash,.source-panel')).toHaveCount(0);
  await shot('citation-pdf-phone');
  await page.close();
}

try {
  app = await start();
  browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
  await open();
  await button('Open Library').click();
  await expect(page.getByText('No works yet')).toBeVisible();
  await shot('empty');
  await add(doi, title);
  await expect(button('Add to a paper')).toHaveCount(0);
  await expect(button('Edit Venue')).toHaveCount(0);
  await button('Add details…').click(); await page.getByRole('menuitem', { name: 'Venue', exact: true }).click();
  await page.locator('.item-fields input[name=venue]').fill('Estuary Journal');
  await page.locator('.item-fields input[name=venue]').press('Enter');
  await expect(button('Edit Venue')).toContainText('Estuary Journal');
  await button('Add tags').click();
  const tag = dialog().getByLabel('Find or create a tag');
  await tag.fill('Estuaries'); await tag.press('Enter');
  await button('Add 1 tag').click();
  await expect(button('Remove tag Estuaries')).toBeVisible();
  await add('arXiv:' + arxiv, preprint);
  const extra = 'Seasonal variation in nest counts';
  await add('@book{nest,title={Nest counts},author={Sky, Robin},year=2019}', 'Nest counts', extra);
  const first = await pdf('coast.pdf'), replacement = await pdf('revised.pdf', 50);
  // The title and author on its first page say that this is the work saved above.
  await fromPdfs(first);
  await expect(page.locator('.library-imports')).toContainText('Already in Library');
  await expect(detail()).toHaveText(title);
  await expect(button('Open PDF')).toBeVisible();
  original(first);
  searched(title);
  const tex = paper('latex', 'Coastal survey', '\\documentclass{article}\n\\begin{document}\n\\section{Counts}\nWinter counts \\cite{baseline} and summer counts\n\\cite{baseline} agree.\n\\bibliography{refs}\n\\end{document}\n',
    'refs.bib', '\uFEFF% Keep these bytes  \r\n@book{baseline,title={Survey methods for beginners},year=2012}\r\n');
  const typ = paper('typst', 'Bird atlas', '= Atlas\n#bibliography("sources.bib")\n', 'sources.bib', '% Atlas references\n');
  paper('yaml', 'Field diary', '= Diary\n#bibliography("books.yml")\n', 'books.yml', 'field:\n  type: Book\n  title: Notes from the meadow\n');
  const initial = paperFiles.get(tex);
  unchanged();
  await page.reload();
  await library();
  await button('Estuaries').press('Enter');
  const search = page.getByLabel('Search works', { exact: true });
  await search.fill('absent');
  await expect(page.getByText('No matching works')).toBeVisible();
  await search.fill('coastal');
  await expect(row(title)).toBeVisible();
  await expect(page.locator('.library-item')).toHaveCount(1);
  await search.press('Escape');
  await button('Clear tags').click();
  await row(title).click();
  await collect('Coastal survey');
  await collect('Bird atlas');
  await collect('Field diary');
  await page.getByRole('treeitem', { name: 'Coastal survey' }).click();
  await expect(page.locator('.library-item')).toHaveCount(2);
  await expect(filters()).toHaveAccessibleName(/References, All/);
  await filterBy('Bibliography');
  await expect(row('baseline')).toBeVisible();
  await expect(row(title)).toHaveCount(0);
  await filterBy('Collected');
  await expect(row(title)).toBeVisible();
  await expect(row('baseline')).toHaveCount(0);
  await filterBy('All');
  await expect(page.locator('.library-item')).toHaveCount(2);
  await shot('collected');
  await page.getByRole('treeitem', { name: 'My Library' }).click();
  await row(title).click();
  await addToPaper('Add to bibliography…');
  await dialog().locator('.work-picker').click(); await pick('Field diary');
  await expect(dialog()).toContainText('This paper has no bibliography.');
  await expect(button('Add to bibliography', dialog())).toBeDisabled();
  await page.keyboard.press('Escape');
  await button('Coastal survey', papers()).click();
  await expect(filters()).toHaveText('2 works');
  await expect(row('baseline')).toBeVisible();
  await expect(detail()).toHaveText(title);
  await button('Add to bibliography…').click();
  const key = dialog().getByLabel('Citation key');
  await key.fill('baseline');
  await button('Add to bibliography', dialog()).click();
  await expect(key).toHaveAttribute('aria-invalid', 'true');
  await key.fill('coast24');
  unchanged();
  await button('Add to bibliography', dialog()).dblclick();
  await expect(filters()).toHaveText('2 works');
  await expect(row('coast24')).toBeVisible();
  await expect(detail()).toHaveText(title);
  appended(tex, 'coast24');
  await shot('cited');
  // Adding from either paper view saves to the shared library without editing the bibliography.
  const local = 'Salt marsh monitoring methods';
  const localBib = '@article{salt,title={' + local + '},author={Reed, Amy},year={2021},doi={10.1000/salt}}';
  await add(localBib, local);
  await expect(filters()).toHaveAccessibleName(/References, All/);
  await expect(row(local)).toContainText('Collected');
  await expect(button('Remove from Coastal survey')).toBeVisible();
  const tagBar = page.locator('.reference-tags');
  await button('Estuaries', tagBar).click();
  await expect(row(local)).toHaveCount(0);
  await expect(row(title)).toBeVisible();
  await button('Tag actions', tagBar).click();
  for (const name of ['Assign color…', 'Rename tag…', 'Delete tag…']) await expect(page.getByRole('menuitem', { name })).toBeVisible();
  await page.keyboard.press('Escape');
  await button('Clear tags', tagBar).click();
  await row(local).click();
  await action('Remove from Collected');
  await expect(row(local)).toHaveCount(0);
  await button('Add work').click();
  await page.getByRole('menuitem', { name: 'From BibTeX…' }).click();
  const bib = dialog().getByLabel('DOI, arXiv ID or BibTeX');
  await bib.fill(localBib + '\n@article{coast,title={' + title + '},doi={' + doi + '}}\n@book{new,title={Seasonal maps}}');
  await bib.press('Control+Enter');
  const remaining = dialog().getByRole('checkbox', { name: 'Seasonal maps' });
  await remaining.uncheck();
  await expect(dialog().getByText('Already in Library', { exact: true })).toHaveCount(2);
  await button('Collect for paper', dialog()).first().click();
  await expect(button('Collect for paper', dialog())).toHaveCount(1);
  await button('Collect for paper', dialog()).click();
  await remaining.check();
  await expect(button('Add to Library', dialog())).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(row(local)).toHaveCount(1);
  await row(local).click();
  await button('Remove from Coastal survey').click();
  await expect(row(local)).toHaveCount(0);
  unchanged();
  await filterBy('Bibliography');
  await filters().press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(page.getByText('No collected works')).toBeVisible();
  fs.writeFileSync(tex, initial); paperFiles.set(tex, initial);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(row(title)).toBeVisible();
  await filterBy('All');
  await expect(filters()).toHaveAccessibleName(/References, All/);
  await filterBy('Bibliography');
  await expect(page.locator('.library-item')).toHaveCount(1);
  await expect(row('coast24')).toHaveCount(0);
  await filterBy('Collected');
  await row(title).click();
  await expect(detail()).toHaveText(title);
  await button('Open Library').click();
  await expect(detail()).toHaveText(title);

  await button('Open PDF').click();
  const reader = page.locator('.library-reader:visible'), field = page.locator('.reading-editor textarea:visible');
  const count = n => expect(page.locator('.reading-row')).toHaveCount(n);
  const tags = reader.locator('.note-tag');
  await count(0);
  const comment = 'Compare winter counts';
  await dragPdfText(page, reader.locator('.textLayer span').filter({ hasText: quote }).first());
  await button('Add note', reader).click();
  await field.fill('Draft comparison'); await field.press('Enter');
  await count(1);
  await tags.first().click();
  await field.fill(comment); await button('Save', page.locator('.reading-pane')).click();
  await expect(field).toHaveCount(0);
  const container = reader.locator('.pdf-container');
  await container.focus(); await page.keyboard.press('m');
  const region = reader.locator('.region-capture');
  await region.hover({ position: { x: 60, y: 90 } });
  const box = await region.boundingBox();
  await page.mouse.move(box.x + box.width * .11, box.y + box.height * .35);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * .47, box.y + box.height * .45, { steps: 8 });
  await page.mouse.up();
  await field.fill('Plot'); await field.press('Enter'); await count(2);
  await container.focus(); await page.keyboard.press('p');
  await reader.locator('.point-capture').click({ position: { x: 390, y: 200 } });
  await field.fill('Check the scale'); await field.press('Enter'); await count(3);
  await container.focus(); await page.keyboard.press('v');
  await tags.first().click();
  await page.locator('.reading-list [data-active]').getByRole('button', { name: 'Note actions' }).click();
  await page.getByRole('menuitem', { name: 'Delete note' }).click(); await count(2);
  await button('Undo', reader).click(); await count(3);
  await expect(page.locator('.reading-row')).toHaveCount(3);
  await shot('notes');
  const download = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Export PDF with notes' }).click();
  const exported = await extractPdfAnnotations(fs.readFileSync(await (await download).path()));
  assert.deepEqual(exported.map(note => note.comment).sort(), [comment, 'Plot', 'Check the scale'].sort());
  original(first);
  const home = () => page.getByRole('tab', { name: 'My Library' }).click();
  await home();
  // Library notes are in the PDF, References lists them beside its claims too.
  let opener;
  async function revisit(back) {
    const library = back === 'Back to Library', note = library ? row(title).first() : workNote(comment);
    if (library) {
      await note.dblclick();
      await page.locator('.reading-row').filter({ hasText: comment }).click();
    } else {
      opener ??= await note.getAttribute('data-opener');
      await expect(note).toHaveAttribute('data-opener', opener);
      await note.click();
    }
    await expect(page.locator('.library-reader:visible .note-tag.active')).toBeInViewport();
    await expect(page.locator('.reading-row[aria-current=true]')).toContainText(comment);
    if (library) await home(); else await button(back).click();
    await expect(note).toBeFocused();
  }
  await revisit('Back to Library');
  await button('Coastal survey', papers()).click();
  await revisit('Back to References');
  await button('Open Library').click();
  await button('Bird atlas', papers()).click();
  await revisit('Back to References');
  await button('Add to bibliography…').click();
  await dialog().getByLabel('Citation key').fill('atlas2024');
  await button('Add to bibliography', dialog()).click();
  await expect(row('atlas2024')).toBeVisible();
  appended(typ, 'atlas2024');
  await expect(page.locator('.library-claims')).toContainText('atlas2024');
  await revisit('Back to References');
  await button('More work actions', page.locator('.library-item-pane')).click();
  await page.getByRole('menuitem', { name: 'Not this work' }).click();
  await expect(button('Add a PDF for atlas2024', page.locator('.library-work'))).toBeVisible();
  await expect(workNote(comment)).toContainText('Location unavailable');
  await choose('Add a PDF for atlas2024', replacement, page.locator('.library-work'));
  await expect(button('Open PDF')).toBeVisible();
  // Keep exercising the independent reader and restart even if the paper's
  // detail has not picked up the new placement. Report failures at exit.
  await expect(workNote(comment), 'Reanchored quote in Cited').toBeEnabled().catch(error => errors.push(error.message));
  await shot('replacement');
  await button('Open PDF').click();
  await expect(reader.locator('.reading-row').filter({ hasText: comment })).toContainText('Page 1');
  await button('Back to References').click();
  await expect(workNote('Check the scale')).toContainText('Location unavailable');
  original(replacement);
  await revisit('Back to References');
  await page.close();
  await checkCitationPages();
  await app.close();
  app = undefined;
  app = await start();
  await open();
  await library(); await row(title).click();
  await expect(button('Remove tag Estuaries')).toBeVisible();
  await expect(button('Remove from Coastal survey')).toBeVisible();
  await expect(papers()).toContainText('atlas2024');
  await revisit('Back to Library');
  unchanged();

  // Import a collaborator's entry that names both identifiers. A separate
  // preprint entry must resolve independently again after an ID correction.
  const early = '@misc{early,title={' + preprint + '},eprint={' + arxiv + '},archiveprefix={arXiv}}\n';
  const bridge = '@article{both,title={' + title + '},doi={' + doi + '},eprint={' + arxiv + '},archiveprefix={arXiv}}\n';
  fs.appendFileSync(tex, early + bridge);
  paperFiles.set(tex, fs.readFileSync(tex));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(papers()).toContainText('both');
  await expect(papers()).toContainText('early');
  await expect(row(preprint)).toHaveCount(0);
  await revisit('Back to Library');
  await button('Edit arXiv').click();
  await page.locator('.item-fields input[name=arxiv]').fill('');
  await page.locator('.item-fields input[name=arxiv]').press('Enter');
  await expect(row(preprint)).toBeVisible();
  await expect(papers()).not.toContainText('early');
  await revisit('Back to Library');

  // The same work has two different keys. Open B's checks while A's report is still cached.
  await button('Bird atlas', papers()).click();
  await expect(page.locator('.library-claims')).toContainText('atlas2024');
  await expect(page.locator('.library-claims')).toContainText('Not cited in the document.');
  await expect(button('Check citations')).toHaveCount(0);
  await button('Open Library').click();
  await page.getByRole('treeitem', { name: 'Coastal survey' }).click();
  await filterBy('Bibliography');
  const keySearch = page.getByLabel('Search works', { exact: true });
  await keySearch.fill('both');
  await expect(page.getByRole('row')).toHaveCount(1);
  await row('both').click();
  await button('References', page.locator('.library-tools')).click();
  await expect(page.locator('.library-claims')).toContainText('both');
  await expect(page.locator('.library-claims')).not.toContainText('atlas2024');
  await expect(page.locator('.library-claims')).toContainText('Not cited in the document.');
  await row('baseline').click();
  await expect(page.locator('.library-claims')).toContainText('baseline');
  await expect(page.locator('.library-claim')).toHaveCount(1);
  await button('Back to Library').click();
  await expect(filters()).toContainText('Bibliography');
  await expect(keySearch).toHaveValue('both');
  await expect(detail()).toHaveText(title);
  await keySearch.press('Escape');
  await page.getByRole('treeitem', { name: 'My Library' }).click();
  await row(preprint).click();
  await expect(papers()).toContainText('early');
  await expect(button('Open PDF')).toHaveCount(0); await expect(page.locator('.work-notes button')).toHaveCount(0);
  await shot('split');
  await row(extra).click();
  await action('Move to Trash…');
  await button('Move to Trash', dialog()).click();
  await expect(row(extra)).toHaveCount(0);

  // A PDF that no source knows has no more than the title printed in it.
  // Adding it to the paper must carry its existing attachment into Cited.
  const untitled = await pdf('unidentified.pdf', 90, 'Deep Sets');
  await fromPdfs(untitled);
  await expect(detail()).toHaveText('Deep Sets');
  await expect(button('Open PDF')).toBeVisible();
  await page.locator('.sidebar .papers-link').click();
  await page.locator('.sidebar .references-link').click();
  await filterBy('Bibliography');
  const transfer = await page.evaluateHandle(({ name, bytes }) => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array(bytes)], name, { type: 'application/pdf' }));
    return data;
  }, { name: untitled.name, bytes: [...untitled.buffer] });
  await page.locator('.library-list-pane').dispatchEvent('drop', { dataTransfer: transfer });
  await transfer.dispose();
  await expect(page.locator('.library-imports')).toContainText('Already in Library');
  await expect(page.getByRole('row', { name: /Deep Sets/ })).toContainText('Collected');
  await expect(detail()).toHaveText('Deep Sets');
  await button('Add to bibliography…').click();
  await dialog().getByLabel('Citation key').fill('deep');
  unchanged();
  await button('Add to bibliography', dialog()).click();
  await expect(filters()).toHaveAccessibleName(/References, All/);
  await expect(page.getByRole('row', { name: /Deep Sets/ }).getByText('deep', { exact: true })).toBeVisible();
  await expect(row('baseline')).toBeVisible();
  await expect(detail()).toHaveText('Deep Sets');
  appended(tex, 'deep', 'misc', ['Deep Sets']);
  await shot('short-cited');
  await expect(button('Open PDF', page.locator('.library-work')), 'Short-title attachment in Cited').toBeVisible().catch(error => errors.push(error.message));
  await button('Open Library').click();
  await expect(detail()).toHaveText('Deep Sets');
  await expect(button('Open PDF')).toBeVisible();
  original(untitled);
  searched('Deep Sets');
  // New routes, including an edit from another client between choosing a
  // survivor and confirming. The author must review it before either ID goes.
  const folder = page.getByRole('treeitem', { name: 'Field records', exact: true });
  await button('New collection').click();
  await dialog().getByLabel('Collection name').fill('Field records');
  await button('Create', dialog()).click();
  await folder.click();
  const records = ['Field record for northern sandbanks', 'Tidal record for northern sandbanks'];
  for (const record of records) {
    await button('Add work').click();
    await page.getByRole('menuitem', { name: 'By hand…' }).click();
    await dialog().getByLabel('Title', { exact: true }).fill(record);
    await button('Add', dialog()).click();
    await expect(detail()).toHaveText(record);
    await expect(folder).toHaveAttribute('aria-selected', 'true');
  }
  await row(records[0]).click(); await row(records[1]).click({ modifiers: ['Control'] });
  await action('Merge works…');
  await dialog().locator('input[type=radio]').first().check();
  await page.route('**/api/library/works/merge', async route => {
    const req = route.request(), { keep, workIds, updatedAt } = req.postDataJSON();
    assert.deepEqual(Object.keys(updatedAt).sort(), workIds.slice().sort());
    const patch = await page.request.patch(app.origin + '/api/library/works/' + keep + '?updatedAt=' + updatedAt[keep], {
      headers: Object.fromEntries(Object.entries(req.headers()).filter(([name]) => name.startsWith('x-papilot-') || name === 'origin')),
      data: { year: 1998 },
    });
    assert.ok(patch.ok(), await patch.text());
    await route.continue();
  }, { times: 1 });
  await button('Merge works', dialog()).click();
  await expect(dialog()).toContainText('Review the changes before merging.');
  await expect(dialog().locator('small').filter({ hasText: 'Year' })).toContainText('1998');
  await expect(dialog().locator('input[type=radio]')).toHaveCount(2);
  await shot('merge-changed');
  await button('Merge works', dialog()).click();
  await expect(dialog()).toHaveCount(0);
  await folder.click();
  await expect(row(records[0])).toBeVisible(); await expect(row(records[1])).toHaveCount(0);
  await row(records[0]).click();
  await expect(button('Edit Year')).toContainText('1998');
  await page.getByRole('treeitem', { name: 'Trash' }).click();
  await row(extra).click(); await button('Restore').click();
  await expect(row(extra)).toHaveCount(0);
  await page.getByRole('treeitem', { name: 'My Library' }).click();
  await expect(row(extra)).toBeVisible();
  // A list shortcut opens the source directly, independently of the detail pane.
  paper('latex-second', 'Marsh survey', '\\documentclass{article}\n\\begin{document}\nMarsh birds \\cite{marsh}.\n\\bibliography{refs}\n\\end{document}\n',
    'refs.bib', '@book{marsh,title={Marsh bird handbook},year=2020}\n');
  await page.reload();
  await library();
  await page.getByRole('treeitem', { name: 'My Library' }).click();
  const work = row('Survey methods for beginners');
  const shortcut = work.locator('.work-location').first();
  await expect(shortcut).toHaveAttribute('title', /Open source editor.*Coastal survey.*1 Counts.*main\.tex:4/);
  await shortcut.click();
  await expect(page.locator('.source-panel .cm-source-flash')).toContainText('Winter counts');
  // Both documents use main.tex. Switching papers must load the right file.
  await library();
  await row('Marsh bird handbook').locator('.work-location').click();
  await expect(page.locator('.source-panel .cm-source-flash')).toContainText('Marsh birds');
  await library();
  await shortcut.click();
  await expect(page.locator('.source-panel .cm-source-flash')).toContainText('Winter counts');
  // Both mentions belong to the same unchecked sentence. Each source
  // button must reveal its own line, including when the editor is already open.
  await page.locator('.sidebar .references-link').click();
  await work.focus();
  await page.keyboard.press('Tab');
  await expect(work.locator('.work-location').first()).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('.source-panel .cm-source-flash')).toContainText('Winter counts');
  for (const [line, text] of [[5, '\\cite{baseline} agree.'], [4, 'Winter counts']]) {
    await page.locator('.sidebar .references-link').click();
    await row('baseline').click();
    await expect(row('baseline').locator('.work-location').first()).toHaveAttribute('title', /Coastal survey.*1 Counts/);
    const claim = page.locator('.library-claim');
    await expect(claim).toHaveCount(1);
    await expect(claim).toContainText('Not checked');
    await expect(claim.locator('.library-claim-where')).toHaveCount(2);
    const jump = claim.getByRole('button', { name: new RegExp('Counts.*main\\.tex:' + line + '$') });
    if (line === 4) {
      await page.setViewportSize({ width: 390, height: 800 });
      await row('baseline').click();
      await jump.click();
    } else await jump.press('Enter');
    await expect(page.locator('.source-panel .cm-source-flash')).toContainText(text);
    await shot('citation-line-' + line);
    if (line === 5) {
      await page.keyboard.press('Control+Home');
      await page.keyboard.insertText('% Unsaved preface\n% Second line\n');
      await expect(page.locator('.source-panel .cm-content')).toContainText('Unsaved preface');
    } else {
      await expect(page.locator('.source-panel .cm-line').nth(5)).toContainText('Winter counts');
      await expect(page.locator('.source-panel .cm-content')).toContainText('Unsaved preface');
    }
  }
  unchanged(); original(replacement);
  try { original(first); } catch (error) { errors.push(error.message); }
  if (errors.length) throw new Error(errors.join('\n\n'));
  console.log('PASS: Library through the real server, bibliography membership, shared notes, export and restart.');
} catch (error) {
  if (page && !page.isClosed()) {
    await shot('failure').catch(() => {});
    console.error(await page.locator('body').innerText().then(text => text.slice(-800)));
  }
  throw error;
} finally {
  await browser?.close();
  await app?.close();
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
