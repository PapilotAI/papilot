import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readyRequirements } from './required-tools-fixture.mjs';

export async function checkLibraryLayout(browser, base, shots) {
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 900 } });
  const page = await context.newPage(), errors = [];
  page.setDefaultTimeout(10000);
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => localStorage.setItem('papilot:setup-seen', '1'));
  const paper = { id: 'p', name: 'Coastal survey', path: '/fixture', createdAt: 1 };
  const state = { version: '0.18.0', csrf: 'fixture', projects: [paper], tasks: [], requests: [],
    runtime: { connected: true, authenticated: false, account: null, error: null, models: [] } };
  const folders = [{ id: 'methods', name: 'Methods', parentId: null }, { id: 'field', name: 'Field notes', parentId: 'methods' }, { id: 'review', name: 'Review', parentId: null }];
  const tags = Array.from({ length: 3000 }, (_, i) => ({ name: 'Topic ' + i, works: 1 }));
  tags.unshift({ name: 'Survey', position: 1, color: '#db505e', works: 2 }, { name: 'Reading', position: 2, color: '#008cb6', works: 3 });
  const hash = 'a'.repeat(64), pdf = { hash, source: 'author', pages: 1, text: 'ready' };
  const works = Array.from({ length: 5000 }, (_, i) => ({
    id: String(i), title: ['A field guide to coastal ecosystems', 'Brownian motion and tidal transport', 'Coastal habitats in a changing climate', 'Coastal habitats in a changing climate'][i] || 'Estuary survey ' + String(i).padStart(4, '0'),
    authors: i % 2 ? ['Maya Chen', 'Liu, Tao'] : ['Maya Chen', 'Liu, Tao', 'James Green'], type: 'article', year: 2001 + i % 25,
    venue: 'Ecology', doi: '10.1234/example', arxiv: null, url: null, fields: { abstract: 'Patterns in the distribution of coastal habitats.' },
    source: { kind: 'bibtex' }, createdAt: 1700000000000, updatedAt: 1700000000000, pdf: i % 5 ? null : pdf,
    tags: i === 0 ? ['Survey', 'Reading'] : i < 3 ? ['Reading'] : [], collections: i < 3 ? ['field'] : [],
    notes: i ? 0 : 1, lastRead: i ? null : 5, trashedAt: null, citedBy: i === 1 ? [{ ...paper, keys: ['chen'] }] : [], collectedFor: [],
  }));
  works[1].citedBy = [
    { ...paper, keys: ['chen'], locations: [
      { file: 'counts.tex', section: '1 Introduction', line: 3, page: 2 },
      { file: 'counts.tex', section: '1 Introduction', line: 6, page: 2 },
      { file: 'methods.tex', section: '2 Methods', line: 5, page: 7 },
    ] },
    { id: 'another', name: 'Field notes', keys: ['transport'], locations: [{ file: 'coast.typ', section: 'Field survey', line: 23 }] },
  ];
  works[1].type = 'mastersthesis';
  works[2].type = 'customtype';
  let read = 0, collectionsOffline = false;
  const byId = id => works.find(w => w.id === id);
  const button = name => page.getByRole('button', { name, exact: true });
  const tree = name => page.getByRole('treeitem', { name, exact: true });
  const item = name => page.getByRole('menuitem', { name, exact: true });
  const row = i => page.locator('.works-window [role=row][data-index="' + i + '"]');
  const shot = async name => {
    await page.screenshot({ path: path.join(shots, 'layout-' + name + '.png'), animations: 'disabled' });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  };
  await page.route('**/api/**', async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname.slice(4), q = url.searchParams;
    const json = (json, status = 200) => route.fulfill({ json, status });
    const body = req.postData() ? req.postDataJSON() : {}, method = req.method();
    if (path === '/state') return json(state);
    if (path === '/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (path === '/runtime/requirements') return json(readyRequirements);
    if (path === '/updates') return json({ currentVersion: state.version, phase: 'idle' });
    if (path.endsWith('/skills')) return json({ skills: [] });
    if (path.endsWith('/manuscript')) return json({ git: null, build: { status: 'failed', error: 'Fixture' }, annotations: [] });
    if (path.endsWith('/git')) return json({ branch: 'main', files: [], head: null });
    if (path === '/library/collections') {
      if (collectionsOffline) return json({ error: 'Temporarily offline' }, 503);
      if (method === 'POST') { const folder = { ...body, id: String(folders.length) }; folders.push(folder); return json(folder); }
      return json({ collections: folders });
    }
    if (path.startsWith('/library/collections/')) {
      const item = folders.find(c => c.id === path.split('/').at(-1));
      if (method === 'PATCH') {
        const { was = item.name, ...changes } = body;
        if (was !== item.name) return json({ error: 'Renamed', code: 'COLLECTION_CHANGED' }, 409);
        Object.assign(item, changes);
      } else folders.splice(folders.indexOf(item), 1);
      return json(item);
    }
    if (path === '/library/tags') {
      if (method === 'GET') return json({ tags: q.get('collectionId') === 'methods' ? [] : tags });
      const tag = tags.find(t => t.name === body.name);
      if (method === 'DELETE' || body.rename) {
        for (const work of works) if (work.tags.includes(body.name)) {
          work.tags = work.tags.flatMap(name => name !== body.name ? [name] : body.rename ? [body.rename] : []);
          work.updatedAt++;
        }
      }
      if (method === 'DELETE') tags.splice(tags.indexOf(tag), 1);
      else Object.assign(tag, body.rename ? { name: body.rename } : body);
      return json({});
    }
    if (path === '/library/export') return route.fulfill({ contentType: 'text/plain', body: '@article{sample}' });
    if (path === '/library/additions') return json({ candidates: [{ id: 'quick', status: 'new', source: 'doi', metadata: { ...works[0], title: 'Quick addition' } }] });
    if (path === '/library/works' && method === 'POST') {
      const work = { ...works[0], id: '5001', title: 'Quick addition', collections: [], tags: [] };
      works.push(work); return json({ work, created: true });
    }
    if (path === '/library/works' && method === 'GET') {
      const place = q.get('place'), folder = q.get('collectionId');
      const items = works.filter(w => (place === 'trash') === !!w.trashedAt && (!folder || w.collections.includes(folder))
        && (place !== 'recent' || w.lastRead) && (place !== 'unfiled' || !w.collections.length)
        && (!q.has('projectId') || w.citedBy.length || w.collectedFor.length)
        && q.getAll('tag').every(tag => w.tags.includes(tag)) && (!q.get('q') || w.title.includes(q.get('q')))
        && (place !== 'duplicates' || w.id === '2' || w.id === '3'));
      if (q.get('order') === 'desc') items.reverse();
      const start = Number(q.get('cursor')), end = start + Number(q.get('limit') || 50);
      return json({ works: items.slice(start, end).map(w => place === 'duplicates' ? { ...w, duplicates: 'group' } : w),
        total: items.length, nextCursor: end < items.length ? String(end) : null, unavailable: [] });
    }
    if (path === '/library/works/merge') {
      assert.deepEqual(body.updatedAt, Object.fromEntries(body.workIds.map(id => [id, byId(id).updatedAt])));
      for (const id of body.workIds) if (id !== body.keep) works.splice(works.indexOf(byId(id)), 1);
      return json(byId(body.keep));
    }
    if (body.workIds || path === '/library/trash') {
      const ids = body.workIds || works.filter(w => w.trashedAt).map(w => w.id);
      for (const id of ids) {
        const w = byId(id);
        if (path === '/library/works/collections') w.collections = [...w.collections, ...body.add ?? []].filter(c => !body.remove?.includes(c));
        if (path === '/library/works/tags') w.tags = [...w.tags, ...body.tags ?? []].filter(c => !body.remove?.includes(c));
        if (path === '/library/works/trash') w.trashedAt = body.restore ? null : 5;
        if (path === '/library/trash') works.splice(works.indexOf(w), 1);
      }
      return json({ updated: ids, failed: [] });
    }
    if (path.includes('/pdfs/')) return route.fulfill({ contentType: 'application/pdf', body: fs.readFileSync('tests/fixtures/outline.pdf') });
    if (path === '/library/works/0/read' && method === 'POST') { read++; return json({}); }
    if (path.endsWith('/notes')) return json({ notes: path.endsWith('/0/notes') ? [{ id: 'note', workId: '0', pdfHash: hash, page: 0, kind: 'note', quote: 'Marsh habitat', comment: '', rect: [0.1, 0.1, 0.2, 0.2] }] : [] });
    if (path.endsWith('/collected/p')) { byId(path.split('/')[3]).collectedFor = [paper]; return json({}); }
    if (/^\/library\/works\/\d+$/.test(path)) {
      const work = byId(path.split('/').at(-1));
      if (method === 'PATCH') {
        assert.equal(q.get('updatedAt'), String(work.updatedAt)); Object.assign(work, body, { fields: { ...work.fields, ...body.fields } }); work.updatedAt++;
      }
      return json(work);
    }
    return json({});
  });
  try {
    await page.goto(base);
    await page.locator('.sidebar .library-link').click();
    await tree('Methods').waitFor();
    await page.getByText('5,000 works', { exact: true }).waitFor();
    assert.ok(await page.locator('.works-window .library-item').count() < 60);
    // Papers, collections and tags are separate groups, and the trash stays at the bottom.
    const groups = await page.locator('.library-places > section').evaluateAll(all => all.map(group => [group.querySelector('h2')?.textContent ?? '', ...[...group.querySelectorAll('[role=treeitem]')].map(item => item.ariaLabel)].join('|')));
    assert.deepEqual(groups, ['|My Library|Recently Read|Duplicate Items', 'Papers|Coastal survey', 'Collections|' + folders.map(c => c.name).join('|') + '|Unfiled Items', 'Tags']);
    await shot('1-library');
    // The title of a group hides what is in it, also after a reload, and is darker while that is the open place.
    const group = name => page.locator('.library-nav-head').getByRole('button', { name, exact: true });
    await tree('Coastal survey').click(); await group('Papers').click();
    await tree('Coastal survey').waitFor({ state: 'detached' });
    await page.locator('.library-nav-head[data-inside]').getByText('Papers', { exact: true }).waitFor();
    await group('Tags').press('Enter'); await page.locator('.library-tags').waitFor({ state: 'detached' });
    await page.reload(); await page.locator('.sidebar .library-link').click();
    await tree('Methods').waitFor();
    assert.deepEqual(await Promise.all(['Papers', 'Collections', 'Tags'].map(name => group(name).getAttribute('aria-expanded'))), ['false', 'true', 'false']);
    assert.equal(await tree('Coastal survey').count() + await page.locator('.library-tags').count(), 0);
    await group('Papers').click(); await group('Tags').click();
    await tree('Coastal survey').waitFor(); await page.locator('.library-tags').waitFor();
    await tree('My Library').click();
    await tree('Methods').click();
    await page.getByText('No matching works').waitFor();
    await page.locator('.library-tags [data-dim]').first().waitFor();
    await shot('4-collection');
    await tree('Field notes').click();
    await row(0).click();
    await page.getByRole('heading', { name: works[0].title }).waitFor();
    await button('Open PDF').waitFor();
    const locations = row(1).locator('.work-location');
    assert.deepEqual(await locations.locator('.work-document').allTextContents(), ['Coastal survey', 'Field notes']);
    assert.deepEqual(await locations.locator('.work-position').allTextContents(), ['p. 2', 'p. 7', 'coast.typ:23']);
    assert.deepEqual(await locations.evaluateAll(links => links.map(link => link.title)), [
      'Open PDF, Coastal survey, 1 Introduction, p. 2', 'Open PDF, Coastal survey, 2 Methods, p. 7',
      'Open source editor, Field notes, Field survey, coast.typ:23',
    ]);
    const above = await row(0).boundingBox(), cited = await row(1).boundingBox(), below = await row(2).boundingBox();
    assert.equal(cited.height, above.height);
    assert.equal(below.y - cited.y, 54);
    assert.equal(cited.y - above.y, 54);
    await page.setViewportSize({ width: 320, height: 800 });
    const small = page.locator('.works-window .library-item').nth(1);
    const moreLocations = small.locator('.work-more');
    await moreLocations.click();
    await page.getByRole('menuitem', { name: /Field notes.*coast.typ:23/ }).waitFor();
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 1440, height: 820 });
    await locations.last().waitFor();
    await shot('2-selected');
    // A work is one row, whatever it holds. Its notes are in the PDF.
    await row(0).press('ArrowRight');
    await row(1).getByText(works[1].title).waitFor();
    assert.equal(await page.locator('.works-window button:visible').count(), 3);
    await row(0).press('b'); await page.getByRole('heading', { name: works[1].title }).waitFor();
    await row(0).dblclick();
    await page.locator('.library-reader .note-layer').first().waitFor();
    await page.getByRole('tab', { name: 'My Library' }).click();
    await row(0).press('Enter');
    await page.locator('.library-reader .note-layer').first().waitFor();
    await page.getByRole('tab', { name: 'My Library' }).click();
    await button('More work actions').click(); await item('Add sticky note…').click();
    await page.locator('.library-reader .point-capture').first().waitFor();
    await page.getByRole('tab', { name: 'My Library' }).click();
    assert.equal(read, 3);
    assert.equal(await page.locator('.library-tabs .panel-tab').count(), 2);
    await page.locator('.library-tabs .panel-tab').last().click({ button: 'middle' });
    await page.locator('.library-tabs').waitFor({ state: 'detached' });
    await button('Edit Type').getByText('Journal Article').waitFor();
    await button('Edit Type').click(); await page.getByLabel('Type', { exact: true }).selectOption({ label: 'Conference Paper' });
    await button('Edit Type').getByText('Conference Paper').waitFor();
    assert.ok(await button('Edit Type').evaluate(button => button === document.activeElement));
    assert.equal(byId('0').type, 'inproceedings');
    // Each row starts with the icon of its type; a type Papilot does not know keeps its own name.
    await row(0).locator('.work-type[title="Conference Paper"]').waitFor();
    assert.deepEqual(await Promise.all([1, 2].map(i => row(i).locator('.work-type').getAttribute('title'))), ['Thesis', 'customtype']);
    // It is level with the marks at the other end of the row.
    assert.ok(await row(0).evaluate(row => {
      const middle = part => { const { top, height } = row.querySelector(part).getBoundingClientRect(); return top + height / 2; };
      return Math.abs(middle('.work-type') - middle('.work-pdf')) < 1;
    }));
    // The number of works, the order, the search and the new work share one bar, right above the first row.
    const layout = await page.locator('.library-browser').evaluate(library => {
      const bar = library.querySelector('.library-page-head'), first = library.querySelector('.works-window [data-index="0"]');
      const controls = ['.library-total', '.library-sort', '.library-search', '[aria-label="Add work"]'].map(part => bar.querySelector(part).getBoundingClientRect());
      const [count, sort, search] = controls;
      return { visible: controls.every(rect => rect.width && rect.height), top: first.getBoundingClientRect().top - bar.getBoundingClientRect().bottom,
        gap: parseFloat(getComputedStyle(bar).columnGap), beforeSort: sort.left - count.right, afterSort: search.left - sort.right };
    });
    assert.ok(layout.visible && layout.top < 8);
    assert.ok(layout.beforeSort >= 0 && layout.beforeSort <= 2 * layout.gap, 'Count stays beside sort');
    assert.ok(Math.abs(layout.afterSort - layout.gap) < 1, 'Sort stays beside search on wide screens');
    await button('Edit Venue').click();
    const input = page.getByLabel('Venue', { exact: true });
    const saveVenue = Promise.withResolvers();
    await page.route('**/library/works/0?updatedAt=*', async route => { await saveVenue.promise; await route.fallback(); }, { times: 1 });
    await input.fill('Marine ecology'); await input.press('Enter');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    saveVenue.resolve();
    await button('Edit Venue').getByText('Marine ecology').waitFor();
    assert.ok(await button('Edit Venue').evaluate(button => button === document.activeElement));
    await button('Edit Venue').click(); await input.fill('Cancel'); await input.press('Escape');
    await button('Edit Venue').getByText('Marine ecology').waitFor();
    // A field without a value has no row. It opens from the menu, and emptying it closes the row again.
    const volume = page.getByLabel('Volume', { exact: true });
    const addVolume = async () => {
      assert.equal(await button('Edit Volume').count(), 0);
      await button('Add details…').click(); await item('Volume').click();
      await volume.and(page.locator(':focus')).waitFor();
    };
    await addVolume(); await volume.press('Escape');
    await button('Add details…').and(page.locator(':focus')).waitFor();
    await addVolume(); await volume.fill('12'); await volume.press('Enter');
    await button('Edit Volume').and(page.locator(':focus')).getByText('12', { exact: true }).waitFor();
    assert.equal(byId('0').fields.volume, '12');
    await button('Edit Volume').click(); await volume.fill(''); await volume.press('Enter');
    await button('Add details…').and(page.locator(':focus')).waitFor();
    assert.equal(byId('0').fields.volume, null);
    await row(1).click(); await button('Edit Type').getByText('Thesis').waitFor();
    await button('Edit Type').click();
    assert.equal(await page.getByLabel('Type', { exact: true }).inputValue(), 'mastersthesis');
    await page.keyboard.press('Escape');
    assert.ok(await button('Edit Type').evaluate(button => button === document.activeElement));
    await row(2).click(); await button('Edit Type').getByText('customtype').waitFor();
    assert.equal(byId('1').type, 'mastersthesis');
    await row(0).click(); await row(0).press('Shift+ArrowDown'); await page.getByText('2 selected').waitFor();
    assert.equal(await page.locator('.library-count button').count(), 0);
    await shot('5-multi');
    await row(2).click({ modifiers: ['Control'] }); await page.getByText('3 selected').waitFor();
    await row(2).press('Shift+F10');
    await item('Add to collection…').waitFor();
    await page.keyboard.press('Escape');
    await row(2).click(); await row(2).press('Delete');
    const dialog = page.locator('dialog[open]').last();
    await dialog.getByText(/works stay in your library/).waitFor();
    await dialog.getByRole('button', { name: 'Remove from collection' }).click();
    await page.locator('.works-window[aria-rowcount="2"] [data-index="0"]').waitFor();
    await row(1).and(page.locator(':focus[aria-selected=true]')).waitFor();
    assert.equal(await row(1).locator('.library-row-title').innerText(), works[1].title);
    assert.deepEqual(byId('2').collections, []);
    await tree('My Library').click();
    await row(1).click(); await row(1).press('Delete');
    await dialog.getByText(/Coastal survey/).waitFor();
    await button('Cancel').click();
    await row(0).dragTo(tree('Coastal survey'));
    await tree('Coastal survey').click();
    await page.getByText('2 works', { exact: true }).waitFor();
    assert.equal(byId('0').collectedFor[0].id, 'p');
    await tree('My Library').click();
    await row(0).dragTo(tree('Review'));
    await tree('Review').click();
    await page.getByText('1 work', { exact: true }).waitFor();
    assert.ok(byId('0').collections.includes('review'));
    // A search box appears once there are too many collections to look through.
    const findFolder = page.getByRole('searchbox', { name: 'Find a collection' });
    assert.equal(await findFolder.count(), 0);
    const sites = Array.from({ length: 12 }, (_, i) => ({ id: 'site' + i, name: 'Site ' + i, parentId: null }));
    folders.push(...sites);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await findFolder.waitFor();
    await tree('Review').press('F2');
    const rename = page.getByLabel('Collection name', { exact: true });
    await page.route('**/library/collections/review', route => route.fulfill({ status: 503, json: { error: 'Offline' } }), { times: 1 });
    await rename.fill('Keep this name'); await rename.press('Enter');
    await page.getByRole('alert').filter({ hasText: 'Offline' }).waitFor();
    await findFolder.fill('Methods');
    await rename.waitFor({ state: 'detached' });
    await findFolder.clear();
    assert.equal(await rename.inputValue(), 'Keep this name');
    assert.ok(await findFolder.evaluate(input => input === document.activeElement));
    const prompts = [];
    const stay = async dialog => { prompts.push(dialog.message()); await dialog.dismiss(); };
    page.on('dialog', stay);
    await page.locator('.sidebar .papers-link').click();
    assert.deepEqual(prompts, ['Discard unsaved library changes?']);
    folders.splice(folders.indexOf(sites[0]), sites.length);
    folders.find(c => c.id === 'review').name = 'Renamed elsewhere';
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await tree('Renamed elsewhere').waitFor();
    await findFolder.waitFor({ state: 'detached' });
    await rename.press('Enter');
    await page.waitForFunction(() => document.querySelector('input[aria-label="Collection name"]')?.readOnly === false);
    assert.match(prompts[1], /Renamed elsewhere/);
    // Another window can finish a rename without a focus or refresh event here.
    folders.find(c => c.id === 'review').name = 'Newer name';
    await rename.press('Enter');
    await page.waitForFunction(() => document.querySelector('input[aria-label="Collection name"]')?.readOnly === false);
    assert.match(prompts[2], /Newer name/);
    assert.equal(folders.find(c => c.id === 'review').name, 'Newer name');
    page.off('dialog', stay);
    assert.equal(await rename.inputValue(), 'Keep this name');
    await rename.press('Escape');
    await tree('Newer name').press('F2');
    await rename.fill('Final review'); await rename.press('Enter');
    await tree('Final review').waitFor();
    await tree('Final review').dragTo(tree('Methods'));
    await page.waitForFunction(() => document.querySelector('[role=treeitem][aria-label="Final review"]')?.ariaLevel === '2');
    await tree('Methods').press('ArrowLeft');
    assert.equal(await tree('Final review').count(), 0);
    await tree('Methods').press('ArrowRight');
    await tree('Final review').waitFor();
    await tree('Final review').press('Shift+F10');
    const download = page.waitForEvent('download');
    await item('Export collection…').click();
    assert.equal(fs.readFileSync(await (await download).path(), 'utf8'), '@article{sample}');
    await tree('Methods').click({ button: 'right' });
    await item('New subcollection…').click();
    await dialog.getByLabel('Collection name').fill('Sampling');
    await button('Create').click();
    await tree('Sampling').waitFor();
    await tree('Sampling').press('Delete');
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
    await tree('Sampling').waitFor({ state: 'detached' });
    await tree('My Library').press('Enter');
    await row(2).click(); await row(2).press('1');
    await page.waitForFunction(() => document.querySelectorAll('[data-index="2"] .work-tag[data-color]').length === 2);
    await row(0).click({ modifiers: ['Shift'] });
    await page.getByText('3 selected').waitFor();
    await button('Survey').click(); await button('Reading').click();
    await page.locator('.works-window[aria-rowcount="2"] [data-index="0"]').waitFor();
    await page.getByText('2 selected').waitFor();
    assert.deepEqual(await page.locator('.library-item[aria-selected=true] .library-row-title').allInnerTexts(), [works[0].title, works[2].title]);
    await shot('6-tag');
    await button('Clear tags').click();
    await page.locator('.works-window[aria-rowcount="5000"] [data-index="0"]').waitFor();
    await page.getByText('2 selected').waitFor();
    await row(1).click(); await button('Survey').click();
    await page.getByText('2 works', { exact: true }).waitFor();
    await button('Clear tags').click();
    const filter = page.getByRole('searchbox', { name: 'Filter tags' });
    await filter.fill('Topic 2999');
    await button('Topic 2999').click({ button: 'right' });
    await item('Assign color…').click();
    await dialog.locator('select').selectOption('3'); await button('Save').click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(tags.at(-1).position, 3);
    await button('Topic 2999').press('Shift+F10');
    await item('Rename tag…').click();
    await dialog.getByLabel('Tag name').fill('Topic 2999 revised');
    await button('Save').click();
    await row(0).dragTo(button('Topic 2999 revised'));
    await page.waitForFunction(() => document.querySelectorAll('[data-index="0"] .work-tag[data-color]').length === 3);
    await button('Topic 2999 revised').click({ button: 'right' });
    await item('Delete tag…').click();
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
    await button('Topic 2999 revised').waitFor({ state: 'detached' });
    await filter.fill('');
    await row(0).click();
    await page.locator('.item-fields .work-tags').getByText('Survey', { exact: true }).waitFor();
    await shot('7-sections');
    await button('Hide item pane').click(); await button('Show item pane').click();
    await page.getByRole('separator', { name: 'Item pane width' }).press('ArrowLeft');
    const sortBy = async (name, from = 'Title') => { await button('Sort by ' + from).click(); await page.getByRole('menuitemradio', { name, exact: true }).click(); };
    await row(0).press('Escape');
    await sortBy('Descending'); await row(0).getByText('Estuary survey 4999').waitFor();
    await button('Sort by Title').and(page.locator(':focus')).waitFor();
    // A row shows the date it is sorted by. Dates start with the newest, names with A.
    assert.equal(await row(0).getByText(/2023/).count(), 0);
    await sortBy('Ascending'); await row(0).getByText(works[0].title).waitFor();
    await sortBy('Date added'); await row(0).getByText('Estuary survey 4999').waitFor(); await row(0).getByText(/^11\/1[45]\/2023$/).waitFor();
    await sortBy('Title', 'Date added'); await row(0).getByText(works[0].title).waitFor();
    // Both selected works move beyond the first cursor when sorting reverses.
    await row(0).click(); await row(1).click({ modifiers: ['Shift'] });
    await sortBy('Descending');
    await row(4999).getByText(works[0].title).waitFor();
    await page.getByText('2 selected').waitFor();
    assert.deepEqual(await page.locator('.library-item[aria-selected=true] .library-row-title').allInnerTexts(), [works[1].title, works[0].title]);
    await sortBy('Ascending'); await row(0).getByText(works[0].title).waitFor();
    await button('Search in').click();
    await page.getByRole('menuitemradio', { name: 'Title, Creator, Year' }).click();
    const search = page.getByRole('searchbox', { name: 'Search works' });
    const byTitle = page.waitForRequest(r => r.url().includes('/works?') && new URL(r.url()).searchParams.get('in') === 'title' && new URL(r.url()).searchParams.get('q') === 'Brownian');
    await search.fill('Brownian'); await byTitle;
    await page.getByText('1 work', { exact: true }).waitFor();
    await search.press('Escape'); await row(0).getByText(works[0].title).waitFor();
    await row(0).click(); await row(0).press('End');
    await row(4999).waitFor();
    await page.waitForFunction(() => document.activeElement?.dataset.index === '4999');
    assert.ok(await page.locator('.works-window .library-item').count() < 60);
    await page.keyboard.press('Home');
    await page.waitForFunction(() => document.activeElement?.dataset.index === '0');
    await page.keyboard.press('Control+a');
    await page.getByText(/5,?000 selected/).waitFor();
    await row(0).press('Escape');
    await tree('Duplicate Items').click();
    // Dragging an unselected duplicate selects and files its whole group.
    await row(0).getByText(works[2].title).waitFor();
    const filed = page.waitForResponse('**/library/works/collections');
    await row(0).dragTo(tree('Final review'));
    await filed;
    await page.getByText('2 selected').waitFor();
    assert.deepEqual(works.slice(2, 4).map(w => w.collections), [['review'], ['review']]);
    await row(0).click(); await page.getByText('2 selected').waitFor();
    await button('Merge works…').click();
    await dialog.locator('input[type=radio]').last().check();
    await shot('10-duplicates');
    await button('Merge works').click(); await dialog.waitFor({ state: 'hidden' });
    assert.ok(byId('3') && !byId('2'));
    await tree('My Library').click(); await row(2).click(); await row(2).press('Delete');
    await button('Move to Trash').click();
    await row(2).and(page.locator(':focus[aria-selected=true]')).getByText(works[3].title).waitFor();
    await page.keyboard.press('Shift+ArrowDown'); await page.getByText('2 selected').waitFor();
    await tree('Trash').click();
    await row(0).getByText(works[2].title).waitFor();
    // Reopening Trash must not expose active works while capability discovery fails.
    collectionsOffline = true;
    await page.reload();
    await page.getByText('Couldn’t load collections.').waitFor();
    await row(0).getByText(works[2].title).waitFor();
    assert.equal(await row(1).count(), 0);
    collectionsOffline = false;
    await button('Retry').click(); await tree('Trash').waitFor();
    await row(0).getByText(works[2].title).waitFor();
    await row(0).click(); await button('Restore').click();
    await page.getByText('No matching works').waitFor();
    await page.getByRole('searchbox', { name: 'Search works' }).and(page.locator(':focus')).waitFor();
    await tree('Final review').click(); await button('Add work').click(); await item('By identifier…').click();
    await dialog.getByLabel('DOI or arXiv ID').fill('10.1234/example');
    await button('Add').click(); await page.getByRole('heading', { name: 'Quick addition' }).waitFor();
    assert.deepEqual(works.at(-1).collections, ['review']);
    await tree('My Library').click();
    // Exercise every width in each supported test locale and color mode. Save
    // representative screenshots without committing dozens of near duplicates.
    const snapshots = ['1440-light-en', '1100-dark-de', '760-light-zh-CN', '390-dark-en', '320-forced-de'];
    for (const lang of ['en', 'de', 'zh-CN']) {
      await page.evaluate(lang => localStorage.setItem('papilot:language', lang), lang);
      await page.reload();
      for (const width of [1440, 1100, 760, 390, 320]) {
        await page.setViewportSize({ width, height: 820 });
        const compact = width <= 760;
        const first = page.locator('.works-window [data-index="0"]');
        await first.waitFor();
        if (compact) {
          const { height } = await first.boundingBox();
          assert.ok(height >= 44 && height < 60, String(height));
        }
        for (const theme of ['light', 'dark', 'forced']) {
          await page.emulateMedia({ colorScheme: theme === 'dark' ? 'dark' : 'light', forcedColors: theme === 'forced' ? 'active' : 'none' });
          const name = width + '-' + theme + '-' + lang;
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, name);
          if (snapshots.includes(name)) await shot(name);
          await first.click();
          await page.getByRole('heading', { name: works[0].title }).waitFor();
          if (compact) {
            await page.locator('.library-back').click();
            await page.locator('.sidebar-toggle').first().click();
            await page.locator('.library-tree').waitFor();
            for (const [selector, size] of [['.library-tree [role=treeitem]', 44], ['.library-tags button', 36]]) {
              const target = page.locator(selector).first();
              await target.waitFor();
              assert.ok((await target.boundingBox()).height >= size, name + ' ' + selector);
            }
            if (snapshots.includes(name)) await shot('drawer-' + width);
            await page.keyboard.press('Escape');
          } else {
            await first.press('Shift+ArrowDown');
            assert.equal(await page.locator('.library-item[aria-selected=true]').count(), 2, name);
            await row(1).press('Escape');
          }
        }
      }
    }
    assert.deepEqual(errors, []);
    console.log('PASS: Tree, tags, 5,000 works, sorting and selection, item fields, merge, trash, filing and touch layouts.');
  } catch (error) {
    await shot('failure'); console.error(errors, (await page.locator('body').innerText()).slice(-450)); throw error;
  } finally { await context.close(); }
}
