import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium } from '../engine/node_modules/playwright/index.mjs';
import { readyRequirements } from './required-tools-fixture.mjs';

// The same collection with and without a paper. All reads, uploads, staged entries,
// conflicts and writes stay in this fixture, including failed/late replies.
const server = Fastify({ forceCloseConnections: true });
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome' });
const paper = { id: 'research', name: 'Retrieval survey', path: '/fixture', createdAt: 1 };
const other = { ...paper, id: 'other', name: 'No bibliography' };
const state = { version: '0.18.0', csrf: 'fixture', projects: [], tasks: [], requests: [],
  runtime: { connected: true, authenticated: false, account: null, error: null, models: [] } };
const hash = 'a'.repeat(64), pdf = { hash, source: 'author', pages: 1, text: 'ready' };
const title = 'Calibration under distribution shift';
const metadata = title => ({ type: 'article', title, authors: ['Maya Chen', 'Daniel Ortiz'], year: 2025, venue: 'SIGIR', doi: '10.1234/example', arxiv: '2503.08214', url: null, fields: {} });
const make = (id, name) => ({ ...metadata(name), id: String(id), source: { kind: 'bibtex' }, createdAt: 1, updatedAt: 1, pdf: null,
  collections: [], lastRead: null, trashedAt: null, notes: 0, citedBy: [], collectedFor: [], tags: [] });
const works = [], requests = [], tagged = [], staged = new Map(), writes = [], uploads = [], errors = [];
const edits = [], removedTags = [];
let count = 0, offline = false, partial = true, step = 'loading', release, missing = false, arrive;
const merged = new Map();
let unavailable = [], referencesChanged = true, racingUpdates = 0, lookups = 0, retries = 0;
const loading = new Promise(resolve => { release = resolve; });
const arriving = new Promise(resolve => { arrive = resolve; });
const base = 'http://127.0.0.1:' + server.server.address().port;
const shots = process.env.PAPILOT_INTERFACE_SHOTS || 'test-results';
fs.mkdirSync(shots, { recursive: true });
try {
  const { checkLibraryTabs } = await import('./check-library-tabs.mjs');
  await checkLibraryTabs(browser, base, shots);
  const { checkLibraryLayout } = await import('./check-library-layout.mjs');
  await checkLibraryLayout(browser, base, shots);
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
  await context.addInitScript(() => localStorage.setItem('papilot:setup-seen', '1'));
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  page.on('pageerror', error => errors.push(error.message));
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true });
  const shot = async name => {
    await page.screenshot({ path: shots + '/works-' + name + '.png', animations: 'disabled' });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  };
  const dialogShot = async name => {
    await shot(name);
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize({ width: 390, height: 844 });
    await shot(name + '-phone-dark');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ colorScheme: 'light' });
  };
  const dialog = page.locator('dialog[open]').last();
  const search = page.getByRole('searchbox', { name: 'Search works' });
  const list = page.locator('.library-list-scroll');
  const row = n => list.locator('[data-index="' + (n - 1) + '"]');
  const place = name => page.getByRole('treeitem', { name, exact: true });
  const importEntry = async () => {
    await button('Add work').press('Enter');
    await page.getByRole('menuitem', { name: 'From BibTeX…' }).click();
  };
  const work = id => works.find(w => w.id === id);
  function stage(status, title) {
    const id = 'candidate' + (++count);
    const candidate = { id, source: 'doi', status, metadata: title ? metadata(title) : null };
    staged.set(id, candidate);
    return candidate;
  }
  await context.route('**/api/**', async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname.slice(4), q = url.searchParams;
    const json = (json, status = 200) => route.fulfill({ status, json });
    const method = req.method();
    if (path === '/state') return json(state);
    if (path === '/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (path === '/runtime/requirements') return json(readyRequirements);
    if (path === '/updates') return json({ currentVersion: state.version, phase: 'idle' });
    const project = /^\/projects\/([^/]+)/.exec(path)?.[1];
    if (project && !state.projects.some(p => p.id === project)) return json({ error: 'This paper is no longer in Papilot.' }, 404);
    if (path.endsWith('/remove')) { state.projects = state.projects.filter(p => p.id !== project); return json({}); }
    if (path.endsWith('/skills')) return json({ skills: [] });
    if (path.endsWith('/library')) return json({ bibs: [], entries: [], absent: [], missing: [], similar: [], duplicates: [], checks: {}, confirmed: {}, citations: [], library: { pending: 0, entries: {} } });
    if (path.endsWith('/manuscript')) return json({ git: null, build: { status: 'failed', error: 'Fixture preview' }, annotations: [] });
    if (path.endsWith('/git')) return json({ branch: 'main', files: [], head: null });
    if (path === '/library/works' && method === 'GET') {
      requests.push(q);
      if (step === 'loading') await loading;
      if (step === 'error') return json({ error: 'Offline' }, 503);
      const text = q.get('q')?.toLowerCase() || '', tag = q.get('tag'), project = q.get('projectId');
      const all = works.filter(w => (q.get('place') === 'trash') === !!w.trashedAt && (!tag || w.tags.includes(tag)) && (!project || [...w.collectedFor, ...w.citedBy].some(item => item.id === project))
        && [w.title, ...w.tags, ...w.authors].join(' ').toLowerCase().includes(text));
      const start = Number(q.get('cursor')), end = start + Number(q.get('limit') || 50);
      if (text === 'late') await new Promise(resolve => setTimeout(resolve, 800));
      return json({ works: all.slice(start, end), total: all.length, nextCursor: end < all.length ? String(end) : null, unavailable });
    }
    if (path === '/library/collections') return json({ collections: [] });
    if (path === '/library/works/trash') {
      assert.equal(method, 'POST');
      const { workIds } = req.postDataJSON();
      if (workIds.includes('3')) {
        if (referencesChanged) {
          referencesChanged = false;
          return json({ error: 'The bibliography changed while checking references. Try again.' }, 409);
        }
        return json({ updated: [], failed: [{ id: '3', error: 'This paper now cites the work.' }] });
      }
      for (const id of workIds) work(id).trashedAt = 5;
      return json({ updated: workIds, failed: [] });
    }
    if (path === '/library/tags') return json({ tags: ['Calibration', 'Evaluation', 'Retrieval'].map(name => ({ name, works: works.filter(w => w.tags.includes(name)).length })) });
    if (path === '/library/works/tags') {
      const { workIds, tags, remove } = req.postDataJSON();
      if (remove) {
        removedTags.push(req.postDataJSON());
        for (const id of workIds) work(id).tags = work(id).tags.filter(t => !remove.includes(t));
        return json({ updated: workIds, failed: [] });
      }
      tagged.push({ workIds, tags });
      const failed = partial && workIds.length > 1 ? [{ id: workIds.at(-1), error: 'Busy' }] : [];
      partial = false;
      const updated = workIds.filter(id => !failed.some(item => item.id === id));
      for (const id of updated) work(id).tags = [...new Set([...work(id).tags, ...tags])];
      return json({ updated, failed });
    }
    if (path === '/library/additions') {
      assert.equal(q.get('online'), offline ? '0' : '1');
      if (offline && req.postDataJSON().text.startsWith('10.')) return json({ candidates: [stage('unidentified')] });
      if (req.postDataJSON().text === 'bad') return json({ candidates: [{ ...stage('failed'), problem: { kind: 'unreachable', message: 'Offline' } }] });
      return json({ candidates: [stage('new', 'Reranking results')] });
    }
    if (path === '/library/works/pdf') {
      assert.equal(method, 'POST');
      assert.ok(req.postDataBuffer().length);
      const name = decodeURIComponent(req.headers()['x-papilot-filename']), tries = uploads.filter(u => u.name === name).length;
      const { online, ...place } = Object.fromEntries(q);
      assert.equal(online, '1');
      uploads.push({ name, place });
      const existing = { 'known.pdf': '1', 'other.pdf': '4', 'attach.pdf': '3' }[name];
      if (existing) {
        const attached = name !== 'other.pdf';
        if (attached) work(existing).pdf ??= pdf;
        return json({ work: work(existing), created: false, attached, identified: true });
      }
      if (name === 'broken.pdf' && !tries) return json({ error: 'The disk is full.' }, 500);
      if (name === 'new.pdf') await arriving;
      const added = { ...make('upload' + (++count), name === 'new.pdf' ? 'A new PDF' : name.replace('.pdf', '')), pdf };
      if (name === 'unknown.pdf') Object.assign(added, { type: 'misc', authors: [], year: null, venue: null, doi: null, arxiv: null, collectedFor: place.projectId ? [paper] : [] });
      works.unshift(added);
      return json({ work: added, created: true, attached: true, identified: name !== 'unknown.pdf', ...(name === 'offline.pdf' && { problem: { kind: 'unreachable', message: 'Offline' } }) });
    }
    if (path.startsWith('/library/additions/')) {
      assert.equal(method, 'DELETE');
      staged.delete(path.split('/').at(-1));
      return json({});
    }
    if (path === '/library/works' && method === 'POST') {
      const { candidateId } = req.postDataJSON(), item = staged.get(candidateId);
      assert.equal(item.status, 'new');
      const added = make(candidateId, item.metadata.title);
      works.unshift(added); staged.delete(candidateId);
      return json({ work: added, created: true });
    }
    if (path.startsWith('/library/works/')) {
      const [, , , id, action, value] = path.split('/'), selected = work(merged.get(id) ?? id);
      if (action === 'read') { assert.equal(method, 'POST'); return json({}); }
      if (action === 'identify') {
        assert.equal(method, 'POST');
        if (selected.title === 'offline') return json(++retries === 1 ? { work: selected, identified: false }
          : { work: selected, identified: true, same: '1' });
        lookups++;
        if (lookups === 2) Object.assign(selected, metadata('A work found at last'));
        return json({ work: selected, identified: lookups === 2 });
      }
      if (action === 'pdfs') return route.fulfill({ contentType: 'application/pdf', body: fs.readFileSync('tests/fixtures/outline.pdf') });
      if (action === 'notes') return json({ notes: id === '1' ? [{ workId: id, id: 'n1', page: 0, rect: [0.1, 0.1, 0.9, 0.2],
        pdfHash: hash, placement: selected.pdf?.hash !== hash && selected.pdf ? { pdfHash: selected.pdf.hash, page: 1, rect: [0.1, 0.1, 0.9, 0.2] } : undefined,
        quote: 'Calibration example', comment: 'Compare with Figure 2', kind: 'note', createdAt: 1, updatedAt: 1 }] : [] });
      if (action === 'pdf' && value === 'find') {
        if (method === 'POST') { assert.equal(q.get('online'), '1'); missing = true; }
        return json({ workId: id, pdf: null, find: missing ? 'paywalled' : null, landing: null });
      }
      if (action === 'pdf') { assert.equal(method, 'PUT'); selected.pdf = pdf; }
      if (action === 'collected') {
        assert.equal(value, paper.id);
        selected.collectedFor = method === 'PUT' ? [paper] : [];
      }
      if (action === 'bibliography') {
        if (method === 'GET') return json({ projectId: q.get('projectId'), files: q.get('projectId') === paper.id ? ['a.bib', 'refs.bib'] : [],
          existing: selected.citedBy.map(item => ({ file: 'refs.bib', key: item.keys[0] })), key: 'chen2025', bibtex: '@article{chen2025}' });
        const body = req.postDataJSON();
        if (body.key === 'changed') return json({ error: 'The bibliography changed.' }, 409);
        if (body.key === 'taken') return json({ code: 'CITATION_KEY_TAKEN', error: 'Key already used.' }, 409);
        writes.push(body); selected.citedBy = [{ ...paper, keys: [body.key] }]; selected.collectedFor = [];
        return json({ ...body, added: true, workId: id });
      }
      if (!action && method === 'PATCH') {
        edits.push([method, q.get('updatedAt')]);
        if (method === 'PATCH' && racingUpdates > 0) {
          racingUpdates--;
          selected.pdf = { ...pdf, hash: String(++selected.updatedAt).repeat(64) };
        }
        if (!q.has('updatedAt')) return json({ error: 'Missing revision' }, 400);
        if (merged.has(id) || q.get('updatedAt') !== String(selected.updatedAt)) return json({ code: 'WORK_CHANGED', error: 'Work changed.' }, 409);
      }
      if (method === 'PATCH') {
        assert.deepEqual(Object.keys(req.postDataJSON()), ['title']);
        Object.assign(selected, req.postDataJSON()); selected.updatedAt++;
      }
      assert.ok(action || method !== 'DELETE', 'Work removal goes through Trash');
      return json(selected);
    }
    return json({});
  });
  const until = async predicate => {
    for (let i = 0; i < 200 && !predicate(); i++) await page.waitForTimeout(30);
    assert.ok(predicate());
  };
  await page.goto(base);
  await button('Open Library').click();
  await page.getByText('Loading works…').waitFor();
  await shot('loading');
  step = 'error'; release();
  await page.getByText('Couldn’t load works.', { exact: false }).first().waitFor();
  await shot('error');
  step = 'ready'; await button('Retry').click();
  await page.getByText('No works yet').waitFor();
  assert.equal(await button('Add work').count(), 1);
  await shot('empty');
  // The library is a place of its own: a reload returns to it.
  await page.reload();
  await page.getByText('No works yet').waitFor();
  await page.locator('.brand-home').click();
  await button('Open Library').waitFor();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k');
  const palette = page.locator('dialog[data-command-palette="true"]');
  await palette.locator('.command-palette-input').fill('Open Library');
  await palette.locator('[data-command-value="action:library"][data-active="true"]').waitFor();
  await page.keyboard.press('Enter');
  await page.getByText('No works yet').waitFor();
  await importEntry();
  const input = dialog.getByRole('textbox', { name: 'DOI, arXiv ID or BibTeX' });
  await input.fill('bad'); await input.press('Control+Enter');
  await button('Retry', dialog).waitFor();
  assert.equal(await input.inputValue(), 'bad');
  await shot('lookup-failed');
  await input.fill('10.1234/abc'); await button('Look up', dialog).click();
  await button('Add to Library').waitFor();
  assert.equal(works.length, 0);
  await shot('review');
  await button('Back', dialog).click();
  assert.equal(await input.inputValue(), '10.1234/abc');
  await button('Look up').click(); await button('Add to Library').click();
  await page.getByRole('heading', { name: 'Reranking results' }).waitFor();
  assert.equal(await button('All papers').count(), 0);
  await button('Find PDF').click(); await button('Retry').waitFor();
  await shot('missing');
  const choose = page.waitForEvent('filechooser');
  await button('Add PDF').click();
  await (await choose).setFiles('tests/fixtures/outline.pdf');
  await button('Open PDF').waitFor();
  const editor = page.locator('.item-heading textarea[name=title]');
  const editTitle = async title => {
    await button('Edit Title').click();
    await editor.fill(title);
  };
  await editTitle('Edited title');
  Object.assign(works[0], { title: 'Other title', venue: 'Other venue', authors: ['Other author'], updatedAt: 2 });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await button('Edit Venue').getByText('Other venue').waitFor();
  await editor.press('Enter');
  const conflict = page.locator('.item-heading [role=alert]');
  await conflict.getByText(/changed in another window/).waitFor();
  assert.deepEqual(edits, [['PATCH', '1']]);
  assert.equal(await editor.inputValue(), 'Edited title');
  assert.match(await conflict.innerText(), /Other title/);
  assert.equal(await button('Edit Venue').innerText(), 'Other venue');
  assert.equal(await button('Edit Authors').innerText(), 'Other author');
  await shot('work-changed');
  // A failed blur save lives in the library. Neither leaving nor reloading
  // may silently throw it away.
  const blocked = [];
  const stay = async dialog => { blocked.push(dialog.type()); await dialog.dismiss(); };
  page.on('dialog', stay);
  await page.locator('.sidebar .papers-link').click();
  assert.deepEqual(blocked, ['confirm']);
  await page.evaluate(() => location.reload());
  await until(() => blocked.length === 2);
  page.off('dialog', stay);
  assert.deepEqual(blocked, ['confirm', 'beforeunload']);
  assert.equal(await editor.inputValue(), 'Edited title');
  await button('Save', conflict).click();
  await page.getByRole('heading', { name: 'Edited title' }).waitFor();
  assert.ok(await button('Edit Title').evaluate(button => button === document.activeElement));
  await editTitle('Title with PDF');
  racingUpdates = 1;
  await editor.press('Tab');
  await until(() => edits.length === 4);
  await page.getByRole('heading', { name: 'Title with PDF' }).waitFor();
  assert.deepEqual(edits.slice(-2), [['PATCH', '3'], ['PATCH', '4']]);
  await editTitle('Keep this edit');
  racingUpdates = 2;
  await editor.press('Enter');
  await conflict.waitFor();
  assert.deepEqual(edits.slice(-2), [['PATCH', '5'], ['PATCH', '6']]);
  assert.equal(await editor.inputValue(), 'Keep this edit');
  await conflict.getByText('Title with PDF', { exact: true }).waitFor();
  await button('Cancel', conflict).click();
  assert.ok(await button('Edit Title').evaluate(button => button === document.activeElement));
  await editTitle('Edit for the old work');
  merged.set(works[0].id, 'published');
  Object.assign(works[0], { id: 'published', venue: 'Published version', updatedAt: 8 });
  await editor.press('Enter');
  await conflict.waitFor();
  assert.deepEqual(edits.at(-1), ['PATCH', '7']);
  assert.equal(await editor.inputValue(), 'Edit for the old work');
  await button('Save', conflict).click();
  await page.getByRole('heading', { name: 'Edit for the old work' }).waitFor();
  await button('More work actions').click(); await page.getByRole('menuitem', { name: 'Move to Trash…' }).click();
  await dialog.getByText(/restore these works/).waitFor();
  await dialogShot('trash');
  await button('Move to Trash', dialog).click();
  await page.getByText('No works yet').waitFor();
  assert.equal(works[0].trashedAt, 5);
  merged.clear(); works.length = 0;
  offline = true;
  await page.evaluate(() => localStorage.setItem('papilot:review:references', 'off'));
  await importEntry();
  await dialog.getByText(/Online lookups are off/).waitFor();
  await input.fill('10.1234/offline'); await input.press('Control+Enter');
  await dialog.getByRole('alert').waitFor();
  assert.match(await dialog.getByRole('alert').innerText(), /Online lookups are off/);
  assert.equal(await input.inputValue(), '10.1234/offline');
  await dialogShot('offline-doi');
  await input.fill('@article{test, title={Title}}'); await input.press('Control+Enter');
  await button('Add to Library').waitFor();
  await page.keyboard.press('Escape'); await until(() => staged.size === 0);
  await page.evaluate(() => localStorage.removeItem('papilot:review:references'));
  offline = false;
  state.projects.push(paper, other);
  state.tasks.push({ id: 'task', projectId: paper.id, title: 'Compare results', status: 'idle', createdAt: 1, updatedAt: 1 });
  await context.addInitScript(() => {
    if (!sessionStorage.getItem('native-test-complete')) {
      window.papilotDesktop = { platform: 'win32',
        onOpenTask: callback => { window.openFixtureTask = callback; },
        onOpenFolder: callback => { window.openFixtureFolder = callback; } };
    }
  });
  works.push(...Array.from({ length: 3500 }, (_, i) => make(i + 1, i === 0 ? title : i === 1 ? 'An unusually long title ' + 'Wissenschaftskommunikation'.repeat(12) : 'Methods in information retrieval ' + (i + 1))));
  Object.assign(works[0], { pdf, tags: ['Calibration'], collectedFor: [paper] });
  await page.reload(); await page.locator('.sidebar .library-link').click();
  await page.getByText('3,500 works', { exact: true }).waitFor();
  await row(1).click();
  await button('Open PDF').waitFor();
  const top = selector => page.locator(selector).evaluate(element => element.getBoundingClientRect().top);
  assert.ok(await top('.sidebar .library-link') < await top('.library-tree'), 'Library switch comes before the tree');
  assert.equal(await page.locator('.sidebar-header .library-link').count(), 0, 'Library leaves the top row free');
  for (const name of ['Add work', 'Hide item pane']) {
    assert.ok(await button(name).evaluate(element => { const { right, top, height } = element.getBoundingClientRect(); return element.contains(document.elementFromPoint(right - 2, top + height / 2)); }), 'Window controls leave ' + name + ' clear');
  }
  await shot('desktop');
  // A keyboard command may replace the reader without a click in the sidebar.
  const draft = page.locator('.reading-editor textarea');
  const transfer = names => page.evaluateHandle(names => {
    const dt = new DataTransfer();
    for (const name of names) dt.items.add(new File(['%PDF'], name, { type: name.endsWith('.pdf') ? 'application/pdf' : 'text/plain' }));
    return dt;
  }, names);
  const drop = async (target, names) => {
    const dataTransfer = await transfer(names);
    await target.dispatchEvent('dragover', { dataTransfer });
    await target.dispatchEvent('drop', { dataTransfer });
  };
  const writeNote = async () => {
    await button('Open PDF').click();
    await page.locator('.library-reader .note-layer').first().waitFor();
    await button('Sticky note').click();
    await page.locator('.point-capture').first().click({ position: { x: 120, y: 190 } });
    await draft.fill('Do not lose this note.');
  };
  work('2').pdf = pdf;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await row(2).locator('.work-pdf svg').waitFor();
  await row(2).dblclick();
  const home = page.getByRole('tab', { name: 'My Library' });
  await home.click(); await row(1).click();
  await writeNote();
  const questions = [];
  const decline = async dialog => { questions.push(dialog.message()); await dialog.dismiss(); };
  page.on('dialog', decline);
  const command = async name => {
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k');
    // Opening clears the field just after the dialog appears.
    await palette.locator('.command-palette-input').waitFor();
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    await palette.locator('.command-palette-input').fill(name);
    await palette.locator('[data-active=true]').getByText(name, { exact: true }).waitFor();
    await page.keyboard.press('Enter');
    await palette.waitFor({ state: 'hidden' });
  };
  const protect = async action => {
    await action();
    assert.deepEqual(questions.splice(0), ['Discard this unsaved note?']);
    assert.equal(await draft.inputValue(), 'Do not lose this note.');
  };
  // The open section is not a way out, so it asks nothing. The next step would see its question.
  await page.locator('.sidebar .library-link').click();
  await protect(() => command('Open References'));
  await protect(() => page.keyboard.press('Control+Backquote'));
  await protect(async () => {
    await page.evaluate(() => { location.hash = 'task=task&msg=message'; });
    await page.waitForFunction(() => !location.hash);
  });
  await protect(() => page.locator('.sidebar .papers-link').click());
  await protect(() => home.click());
  await protect(() => page.locator('.library-tabs [role=tab]').nth(1).click());
  await protect(() => page.locator('.library-tabs [data-selected] .panel-tab-close').click());
  await protect(() => page.locator('.library-tabs [aria-selected=true]').click({ button: 'middle' }));
  await protect(() => page.locator('.library-tabs [aria-selected=true]').press('Delete'));
  await protect(() => page.keyboard.press('Control+Tab'));
  await protect(() => page.keyboard.press('Control+2'));
  await protect(() => page.evaluate(() => window.dispatchEvent(new Event('papilot:close-tab', { cancelable: true }))));
  await protect(async () => {
    await page.locator('.library-tabs [aria-selected=true]').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Close all tabs' }).click();
  });
  page.off('dialog', decline);
  const unloading = page.waitForEvent('dialog').then(async warning => {
    assert.equal(warning.type(), 'beforeunload'); await warning.dismiss();
  });
  await page.evaluate(() => location.reload());
  await unloading;
  assert.equal(await draft.inputValue(), 'Do not lose this note.');
  page.on('dialog', decline);
  await protect(async () => {
    const warning = page.waitForEvent('dialog');
    await page.evaluate(() => window.openFixtureTask('task'));
    await warning;
  });
  await protect(() => page.evaluate(() => window.openFixtureFolder('/fixture')));
  await shot('protected-note');
  page.off('dialog', decline);
  page.once('dialog', question => question.accept());
  await command('Open References');
  const filters = page.locator('.reference-menu button[aria-haspopup]');
  await filters.waitFor();
  // Another window removes this paper. Its reader stays until the author closes it.
  const reader = page.locator('.library-reader'), switcher = page.locator('.project-switcher');
  const update = async () => {
    const answered = page.waitForResponse(response => new URL(response.url()).pathname === '/api/state');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await answered;
    await page.waitForTimeout(300);
  };
  await filters.click();
  await page.getByRole('menuitemradio', { name: 'Collected', exact: true }).click();
  await row(1).click();
  await button('More work actions').click();
  await page.getByRole('menuitem', { name: 'Move to Trash…' }).click();
  await dialog.getByText(/restore these works/).waitFor();
  await button('Cancel', dialog).click();
  await writeNote();
  page.on('dialog', decline);
  await page.locator('.sidebar .references-link').click();
  await protect(async () => {
    await drop(reader, ['known.pdf']);
    await until(() => questions.length && uploads.length);
  });
  assert.deepEqual(uploads.shift(), { name: 'known.pdf', place: { projectId: paper.id } });
  state.projects = [other];
  await update();
  assert.equal(await draft.inputValue(), 'Do not lose this note.');
  assert.deepEqual(questions, []);
  assert.equal(await page.locator('.toast[role=alert]').count(), 0);
  await shot('paper-removed');
  // Nothing may offer the removed paper's pages: they would open another paper's.
  const removeHere = async name => {
    await switcher.click();
    await page.getByRole('menuitem', { name: 'Edit ' + name, exact: true }).click();
    await button('Remove document', dialog).click();
    await button('Remove from Papilot', dialog).click();
    await dialog.waitFor({ state: 'hidden' });
  };
  await page.waitForFunction(() => !document.querySelector('.sidebar .manuscript-link, .sidebar .references-link, .sidebar .git-link, .repo-files-anchor'));
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k');
  await palette.getByText('Open Library', { exact: true }).waitFor();
  assert.equal(await palette.getByText(/Open (Manuscript|source editor|References)/).count(), 0);
  await page.keyboard.press('Escape');
  await palette.waitFor({ state: 'hidden' });
  await removeHere(other.name);
  assert.equal(await draft.inputValue(), 'Do not lose this note.');
  assert.deepEqual(questions, []);
  await button('Save', page.locator('.reading-editor')).click();
  await draft.waitFor({ state: 'hidden' });
  assert.equal(await reader.count(), 1);
  await button('Back to References', reader).click();
  await button('Open Library').waitFor();
  assert.equal(await reader.count(), 0);
  // Removing another paper first keeps the same protection. Removing this one here closes its PDF.
  state.projects = [paper, other];
  await page.evaluate(id => localStorage.setItem('papilot:project', id), paper.id);
  await page.reload();
  await page.locator('.sidebar .references-link').click();
  await writeNote();
  await removeHere(other.name);
  state.projects = [];
  await update();
  assert.equal(await draft.inputValue(), 'Do not lose this note.');
  assert.deepEqual(questions, []);
  state.projects = [paper, other];
  await update();
  await switcher.click();
  await page.getByRole('menuitem', { name: 'Edit ' + paper.name, exact: true }).click();
  await button('Remove document', dialog).click();
  page.off('dialog', decline);
  page.once('dialog', question => question.accept());
  await button('Remove from Papilot', dialog).click();
  await switcher.getByText(other.name).waitFor();
  assert.equal(await reader.count(), 0);
  state.projects = [paper, other];
  await page.evaluate(id => localStorage.setItem('papilot:project', id), paper.id);
  await page.evaluate(() => sessionStorage.setItem('native-test-complete', '1'));
  state.tasks.length = 0;
  await page.reload();
  await page.locator('.sidebar .library-link').click();
  await home.waitFor(); await home.click();
  await search.focus();
  await search.evaluate(field => field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })));
  await search.fill('未完成');
  await page.waitForTimeout(400);
  assert.ok(!requests.some(q => q.get('q') === '未完成'));
  await search.evaluate(field => field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })));
  await search.fill('late');
  await until(() => requests.some(q => q.get('q') === 'late'));
  await search.fill('Calibration');
  await page.getByText('1 work', { exact: true }).waitFor();
  await page.waitForTimeout(900);
  assert.equal(await search.evaluate(field => document.activeElement === field), true);
  await search.press('Escape');
  await page.getByText('3,500 works', { exact: true }).waitFor();
  await place(paper.name).press('Enter');
  const picker = page.locator('.work-options input');
  const addToPaper = async name => { await button('Add to a paper').click(); await page.getByRole('menuitem', { name, exact: true }).click(); };
  await button('Calibration').click();
  await search.fill('absent');
  await page.getByText('No matching works').waitFor();
  await shot('no-results');
  assert.ok(requests.some(q => q.get('q') === 'absent' && q.get('tag') === 'Calibration' && q.get('projectId') === paper.id));
  await search.press('Escape');
  await page.getByText('1 work', { exact: true }).waitFor();
  await row(1).click();
  await addToPaper('Add to bibliography…');
  await dialog.getByText(paper.name, { exact: true }).waitFor();
  await dialog.getByLabel('Citation key').waitFor();
  assert.equal(await button('Choose a paper…', dialog).count(), 0);
  await page.keyboard.press('Escape');
  await search.fill('absent'); await button('Clear search and filters').click();
  await page.getByText('3,500 works', { exact: true }).waitFor();
  await row(1).click();
  await addToPaper('Add to bibliography…');
  await button('Choose a paper…', dialog).waitFor();
  assert.equal(await button('Add to bibliography', dialog).isDisabled(), true);
  await page.keyboard.press('Escape');
  await button('Show more').evaluate(button => button.click());
  await page.waitForFunction(() => document.querySelector('.works-window')?.offsetHeight > 6000);
  await list.evaluate(el => { el.scrollTop = 96 * 54; });
  await row(100).click({ modifiers: ['Control'] });
  assert.ok(await list.locator('.library-item').count() < 60);
  await shot('selection');
  await button('More work actions').click();
  await page.getByRole('menuitem', { name: 'Add tags…' }).click();
  await dialog.getByLabel('Find or create a tag').fill('Original');
  await dialog.getByLabel('Find or create a tag').press('Enter');
  await dialog.getByRole('checkbox', { name: 'Evaluation' }).check();
  await button('Add 2 tags').click(); await dialog.getByText(/Couldn’t tag/).waitFor();
  await shot('partial');
  await button('Add 2 tags').click(); await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(tagged.map(r => r.workIds), [['1', '100'], ['100']]);
  await search.fill('Calibration'); await page.getByText('1 work', { exact: true }).waitFor();
  await row(1).click();
  work('1').tags.push('In another window');
  await button('Remove tag Original').click();
  await until(() => !works[0].tags.includes('Original'));
  assert.deepEqual(removedTags, [{ workIds: ['1'], remove: ['Original'] }]);
  assert.ok(works[0].tags.includes('In another window'));
  await button('Add tags').click();
  const tagName = dialog.getByLabel('Find or create a tag');
  await tagName.fill('retrieval');
  await dialog.getByRole('checkbox', { name: 'Retrieval' }).waitFor();
  await button('Create “retrieval”', dialog).waitFor();
  await tagName.fill('');
  await dialog.getByRole('checkbox', { name: 'Retrieval' }).check(); await button('Add 1 tag').click();
  await button('Remove tag Retrieval').waitFor();
  Object.assign(work('1'), { pdf: { ...pdf, hash: 'b'.repeat(64), pages: 2 }, notes: 1 });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await row(1).locator('.work-pdf svg').waitFor();
  await row(1).dblclick(); await reader.locator('.reading-row').filter({ hasText: 'Page 2' }).click();
  await reader.locator('.reading-row[aria-current=true]').waitFor();
  await home.click();
  await page.waitForFunction(() => document.activeElement?.matches('.library-item[data-index="0"]'));
  assert.equal(await search.inputValue(), 'Calibration');
  await button('Remove from Retrieval survey').click();
  await until(() => !works[0].collectedFor.length);
  await addToPaper('Collect for paper…'); await button('Choose a paper…', dialog).click();
  await picker.fill('Retrieval'); await picker.press('Enter');
  await shot('collect');
  await button('Collect for this paper', dialog).click(); await button('Remove from Retrieval survey').waitFor();
  assert.deepEqual(writes, []);
  await addToPaper('Add to bibliography…');
  await button('Choose a paper…', dialog).click(); await picker.press('End'); await picker.press('Enter');
  await dialog.getByText('This paper has no bibliography.').waitFor();
  await button('No bibliography', dialog).click(); await picker.press('Home'); await picker.press('Enter');
  await button('a.bib', dialog).click(); await picker.press('End'); await picker.press('Enter');
  const key = dialog.getByLabel('Citation key');
  await key.fill('changed'); await button('Add to bibliography', dialog).click();
  await dialog.getByRole('alert').filter({ hasText: 'The bibliography changed.' }).waitFor();
  assert.equal(await key.getAttribute('aria-invalid'), 'false');
  assert.ok(await button('Add to bibliography', dialog).isEnabled());
  await key.fill('taken'); await key.press('Enter');
  assert.deepEqual(writes, []);
  await button('Add to bibliography', dialog).click(); await button('Use chen2025', dialog).waitFor();
  assert.ok(await button('Add to bibliography', dialog).isDisabled());
  assert.equal(await key.evaluate(input => document.getElementById(input.getAttribute('aria-describedby'))?.textContent), 'Key already used.');
  assert.ok(await key.evaluate(input => input === document.activeElement));
  await dialogShot('conflict');
  await button('Use chen2025', dialog).click();
  assert.equal(await key.getAttribute('aria-describedby'), null);
  await button('Add to bibliography', dialog).click();
  await page.getByText('chen2025', { exact: true }).waitFor();
  assert.deepEqual(writes, [{ projectId: paper.id, key: 'chen2025', file: 'refs.bib' }]);
  await search.press('Escape');
  await page.getByText('3,500 works', { exact: true }).waitFor();
  // PDFs are saved where they land, without a question. What the author would
  // miss in the list stays above it: a failure, or a PDF of a work already there.
  const over = page.locator('.work-drop-overlay'), notices = page.locator('.library-imports .library-item');
  const notice = name => notices.filter({ hasText: name });
  Object.assign(work('4'), { pdf: { ...pdf, hash: 'c'.repeat(64) } });
  const dragged = { dataTransfer: await transfer(['a.pdf']) };
  await list.dispatchEvent('dragover', dragged);
  await over.getByText('Add to “My Library”').waitFor();
  await shot('drop');
  await place(paper.name).dispatchEvent('dragover', dragged);
  await over.waitFor({ state: 'hidden' });
  assert.equal(await place(paper.name).getAttribute('data-over'), '');
  await place(paper.name).dispatchEvent('dragleave', dragged);
  await list.dispatchEvent('dragover', dragged);
  await page.evaluate(() => window.dispatchEvent(new DragEvent('dragleave')));
  await over.waitFor({ state: 'hidden' });
  await drop(list, ['known.pdf', 'other.pdf', 'new.pdf', 'broken.pdf', 'notes.txt']);
  await notice('new.pdf').getByText('Finding its details…').waitFor();
  await notice('The disk is full.').waitFor();
  await page.getByText('Added 1 of 4 PDFs…').waitFor();
  await shot('importing');
  arrive();
  await page.getByText('3,501 works', { exact: true }).waitFor();
  await page.locator('.library-count').getByText('3 selected').waitFor();
  assert.equal(await notices.count(), 4);
  await notice(title).getByText('Already in Library', { exact: true }).waitFor();
  await notice('notes.txt').getByText('This is not a PDF.').waitFor();
  assert.equal(await button('Retry', notice('notes.txt')).count(), 0);
  await shot('imported');
  await button('Use this PDF', notice(work('4').title)).click();
  await notice(work('4').title).getByText('Already in Library', { exact: true }).waitFor();
  assert.equal(work('4').pdf, pdf);
  await button('Retry', notice('broken.pdf')).click();
  await page.getByText('3,502 works', { exact: true }).waitFor();
  for (let left = await notices.count(); left; left--) await button('Dismiss', notices.first()).click();
  await page.locator('.library-imports').waitFor({ state: 'hidden' });
  assert.deepEqual(uploads.map(u => u.name), ['known.pdf', 'other.pdf', 'new.pdf', 'broken.pdf', 'broken.pdf']);
  // The place it is dropped on opens. A work nothing is known of can be looked up again.
  await drop(place(paper.name), ['unknown.pdf']);
  await page.getByRole('heading', { name: 'unknown', exact: true }).waitFor();
  assert.deepEqual(uploads.at(-1).place, { projectId: paper.id });
  assert.equal(await place(paper.name).getAttribute('aria-selected'), 'true');
  await button('Find details').click();
  await page.getByText(/No details found/).waitFor();
  await shot('no-details');
  await button('Find details').click();
  await page.getByRole('heading', { name: 'A work found at last', exact: true }).waitFor();
  assert.equal(await button('Find details').count(), 0);
  // A dialog keeps files away, and a PDF that is open gives way to the list.
  await importEntry();
  await drop(list, ['ignored.pdf']);
  await page.keyboard.press('Escape'); await dialog.waitFor({ state: 'hidden' });
  await button('Open PDF').click();
  const reading = page.locator('.library-reader:visible');
  await reading.waitFor(); await drop(reading, ['offline.pdf']);
  await notice('offline').getByText('Saved. Couldn’t look up its details.').waitFor();
  await page.getByText('3,504 works', { exact: true }).waitFor({ state: 'hidden' });
  await button('Retry', notice('offline')).press('Enter');
  await notice('offline').getByText(/No details found/).waitFor();
  await button('Retry', notice('offline')).click();
  await dialog.getByText('Choose the work to keep').waitFor();
  assert.equal(await dialog.getByRole('radio').count(), 2);
  await dialog.getByText(title, { exact: true }).waitFor();
  await dialog.getByText('offline', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await page.locator('.library-imports').waitFor({ state: 'hidden' });
  assert.deepEqual(uploads.at(-1), { name: 'offline.pdf', place: { projectId: paper.id } });
  // From the papers, the switch above them takes PDFs as well.
  await page.locator('.sidebar .papers-link').click();
  unavailable = [other];
  await drop(page.locator('.sidebar .library-link'), ['attach.pdf']);
  await notice(work('3').title).getByText('Already in Library', { exact: true }).waitFor();
  assert.equal(await place('My Library').getAttribute('aria-selected'), 'true');
  assert.equal(work('3').pdf, pdf);
  assert.equal(works.length, 3504);
  assert.equal(writes.length, 1);
  await page.getByRole('heading', { name: work('3').title, exact: true }).waitFor();
  await page.getByText(/Couldn’t read the bibliography for/).waitFor();
  await button('More work actions').click();
  await page.getByRole('menuitem', { name: 'Move to Trash…' }).click();
  await dialog.getByText(/restore these works/).waitFor();
  await shot('delete-warning');
  await button('Move to Trash', dialog).click();
  await dialog.getByText(/bibliography changed while checking references/).waitFor();
  assert.ok(await button('Move to Trash', dialog).isEnabled());
  await button('Move to Trash', dialog).click();
  await dialog.getByText(/now cites the work/).waitFor();
  assert.equal(work('3').trashedAt, null);
  unavailable = [];
  await button('Cancel', dialog).click();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.getByText(/Couldn’t read the bibliography for/).waitFor({ state: 'hidden' });

  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({ width: 1100, height: 730 });
  await row(4).click();
  await shot('long-title-dark');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('.library-list-pane').waitFor();
  await shot('phone-dark');
  await row(3).click();
  await button('Open PDF').waitFor();
  await shot('phone-detail-dark');
  await button('Open PDF').click(); await button('My Library').click();
  await page.waitForFunction(() => document.activeElement?.textContent.includes('Open PDF'));
  await button('Back to Library').click();
  assert.ok(await row(3).evaluate(b => b === document.activeElement));
  await importEntry(); await input.fill('@article{test, title={Title}}');
  await shot('phone-add-dark');
  await page.keyboard.press('Escape');
  await page.emulateMedia({ forcedColors: 'active', colorScheme: 'light' });
  await shot('phone-forced');
  await page.emulateMedia({ forcedColors: 'none' });
  await button('Show task list').click(); await page.locator('.sidebar .library-link').waitFor();
  await shot('drawer');
  await page.keyboard.press('Escape');
  await page.evaluate(() => { localStorage.setItem('papilot:language', 'de'); });
  await page.reload();
  await page.locator('.sidebar-toggle').first().click();
  await page.locator('.sidebar .library-link').click();
  await row(1).waitFor();
  await shot('phone-light-de');
  // The longest labels still fit the narrowest phone.
  for (const language of ['de', 'fr']) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(value => { localStorage.setItem('papilot:language', value); }, language);
    await page.reload();
    await page.locator('.sidebar-toggle').first().click();
    await page.locator('.sidebar .library-link').click();
    await row(1).waitFor();
    await page.setViewportSize({ width: 320, height: 700 });
    await shot('narrow-' + language);
    assert.deepEqual(await page.locator('.library-page-head>:is(h2,.button),.work-filter .work-picker>span').evaluateAll(elements => elements
      .filter(e => e.scrollWidth > e.clientWidth + 1 || e.scrollHeight > e.clientHeight + 1).map(e => e.textContent)), [], language + ' labels are cut off at 320 px');
  }
  assert.deepEqual(errors, []);
  console.log('PASS: global Library, dropped PDFs, staged entries, metadata and tags, explicit bibliography targets, keyboard and phone.');
  const { checkLibraryDiscovery } = await import('./check-library-discovery.mjs');
  for (const scenario of ['import', 'progress', 'query', 'replaced', 'empty', 'suggestions', 'locations', 'stale']) {
    await checkLibraryDiscovery(browser, base, scenario);
  }
} catch (error) {
  console.error(error);
  const page = browser.contexts()[0]?.pages()[0];
  if (page) {
    await page.screenshot({ path: shots + '/works-failure.png' });
    console.error(await page.locator('body').innerText().then(value => value.slice(-800)), errors);
  }
  throw error;
} finally {
  await browser.close();
  await server.close();
}
