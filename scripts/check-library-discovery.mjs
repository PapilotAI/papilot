// Runs from check-library-page against the built app. Only synthetic works,
// notes and server responses, including interrupted and late responses.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { expect } from './playwright.mjs';
import { readyRequirements } from './required-tools-fixture.mjs';

export async function checkLibraryDiscovery(browser, base, scenario = 'import') {
  const shots = process.env.PAPILOT_INTERFACE_SHOTS || 'test-results';
  fs.mkdirSync(shots, { recursive: true });
  const doc = await PDFDocument.create();
  doc.addPage([600, 800]).drawText('Coastal observations', { x: 60, y: 720, size: 22 });
  doc.addPage([600, 800]).drawText('We counted coastal birds at low tide.', { x: 60, y: 700, size: 16 });
  const pdf = Buffer.from(await doc.save());
  const paper = { id: 'p', name: 'Coastal survey', path: '/fixture', createdAt: 1 };
  const state = { version: '0.18.0', csrf: 'fixture', projects: [paper, { ...paper, id: 'q', name: 'Unrelated paper' }], tasks: [], requests: [],
    runtime: { connected: true, authenticated: false, account: null, error: null, models: [] } };
  const title = '迁徙与栖息地 · Coastal bird counts across seasons, water levels and habitats of the eastern shoreline';
  const hash = 'b'.repeat(64), rect = [.1, .108, .53, .131];
  const item = { id: 'work', type: 'article', title, authors: ['Chen Lin', '李静'], year: 2026, venue: 'Ecology', source: { kind: 'bibtex' },
    fields: {}, lastRead: null, trashedAt: null, collections: [], notes: 2, createdAt: 1, updatedAt: 1, pdf: { hash, source: 'author', text: 'ready', pages: 2 }, citedBy: [{ ...paper, keys: ['chen'] }], collectedFor: [], tags: [],
    zotero: [{ library: null, url: 'zotero://select/library/items/A123BCDE' }, { library: 'Wetlands', url: 'zotero://select/groups/32/items/A123BCDF' },
      { library: 'Unsafe', url: 'zotero://open-pdf/library/items/A123BCDE' }, { library: null, url: 'javascript:alert(1)' }] };
  const note = { id: 'note', workId: item.id, pdfHash: hash, kind: 'note', page: 1, rect, rects: [rect], quote: 'We counted coastal birds at low tide.',
    comment: '迁徙数据，秋季调查。', createdAt: 1, updatedAt: 1, zotero: { state: 'edited', type: 'highlight', author: '李静' } };
  const entry = { id: 'e', key: 'chen', type: 'article', fields: [{ name: 'title', value: title }], file: 'refs.bib', lines: [1, 4], cited: [{ file: 'main.tex', line: 3 }] };
  const sentence = { id: 's', keys: ['chen'], file: 'main.tex', line: 3, sentence: 'Birds were counted at low tide [chen].', findings: {} };
  const report = { bibs: ['refs.bib'], absent: [], missing: [], duplicates: [], similar: [], checks: {}, pending: 0, confirmed: {}, uncited: 0, suggestions: [],
    entries: [entry], library: { pending: 0, entries: { e: { workId: item.id, pdf: item.pdf } } }, citations: [sentence] };
  const match = { workId: item.id, title, authors: item.authors, year: item.year, page: 2, marks: [{ page: 2, rect }], pdfHash: hash, text: note.quote };
  const finding = { verdict: 'partial', author: true, note: '', pdf: hash, checkedAt: 1, evidence: [{ page: 2, marks: match.marks, quote: note.quote }] };
  const proposal = { id: 'suggestion', workId: 'uncited', key: 'chen', file: 'main.tex', line: 18, section: null,
    sentence: 'Flocks gather in the evening.', verdict: 'supported', note: 'Observation at dusk.', evidence: finding.evidence, pdf: hash, checkedAt: 1 };
  const status = { local: { state: 'ready', chosen: null, dataDir: '/fixture', items: 3, withPdf: 1, citationKeys: 3 }, account: null, use: false,
    import: { libraries: [{ id: 'mine', name: null, on: false, items: 3, annotations: 7 },
      { id: 'team', name: '湿地生态与候鸟迁徙 · Coastal birds field observations', on: false, items: 321, annotations: 10 }], running: null, last: null, problem: null } };
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1360, height: 870 }, colorScheme: 'light' });
  const page = await context.newPage(), errors = [], writes = [], searches = [], delayed = Promise.withResolvers();
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    localStorage.setItem('papilot:setup-seen', '1');
    localStorage.setItem('papilot:language', 'en');
    localStorage.setItem('papilot:page', 'library');
  });
  const shot = async name => {
    await page.screenshot({ path: path.join(shots, 'discovery-' + name + '.png'), animations: 'disabled' });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  };
  const size = async (width, colorScheme) => {
    await page.setViewportSize({ width, height: 840 });
    await page.emulateMedia({ colorScheme });
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe(colorScheme);
  };
  const button = (name, root = page) => root.getByRole('button', { name, exact: true });
  let count = scenario === 'import' ? 0 : 3, fail = true, old = scenario === 'import';
  let indexing = true, importing = false, statusReads = 0, expiredCursors = 0;
  const refusals = ['STALE_NOTE', 'STALE_PDF'];
  let reports = 0, deleted = false;
  const appends = [], requests = [];
  const bothSizes = async name => {
    await shot(name);
    await size(390, 'dark');
    if (scenario === 'locations' || scenario === 'stale') {
      await page.locator('.library-row').first().click();
      await expect(button('Remove evidence')).toBeVisible();
    }
    await shot(name + '-phone');
    await size(1360, 'light');
  };
  await page.route('**/api/**', async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname.slice(4), params = url.searchParams;
    const json = (json, status = 200) => route.fulfill({ json, status });
    if (path === '/state') return json(state);
    if (path === '/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (path === '/runtime/requirements') return json(readyRequirements);
    if (path === '/updates') return json({ currentVersion: state.version, phase: 'idle' });
    if (path.endsWith('/git')) return json({ branch: 'main', files: [], head: null });
    if (path.endsWith('/skills')) return json({ skills: [] });
    if (path.endsWith('/manuscript')) return json({ git: null, build: { status: 'failed', error: 'Fixture' }, annotations: [] });
    if (path === '/projects/p/manuscript/source') return json({ file: params.get('file'), revision: 'fixture', text: '\n'.repeat(22) + proposal.sentence, base: null });
    if (path === '/library/zotero') {
      statusReads++;
      if (scenario === 'progress') return json({ ...status, import: { ...status.import, running: importing ? { done: 2, total: 8 } : null } });
      if (old) return json({ ...status, import: undefined });
      if (!params.has('sync') && status.import.running) {
        status.import.running = null;
        status.import.last = { at: Date.now(), works: 3, notes: 4, waiting: 2, unsupported: 1 };
        status.import.problem = 'busy';
        status.import.hiddenGroups = true;
        count = 3;
      }
      return json(status);
    }
    if (path === '/library/zotero/import') {
      assert.equal(req.method(), 'PUT');
      const { libraries } = req.postDataJSON();
      assert.deepEqual(libraries, ['mine']);
      if (fail) { fail = false; return json({ error: 'Import unavailable.' }, 503); }
      status.import.libraries[0].on = true;
      status.import.running = { done: 1, total: 3 };
      return json(status);
    }
    if (path === '/library/works') {
      requests.push(params.get('q'));
      const works = Array.from({ length: params.get('projectId') ? report.entries.length : params.get('q') === 'coastal' ? 300 : count }, (_, i) => i ? { ...item, id: 'w' + i, title: 'Coastal observations ' + i } : item);
      return json({ works, total: works.length, nextCursor: null, unavailable: [] });
    }
    if (path === '/library/collections') return json({ collections: [] });
    if (path.endsWith('/read') && req.method() === 'POST') return json({});
    if (path === '/library/tags') return json({ tags: [] });
    if (path === '/library/search') {
      const query = params.get('q'), cursor = params.get('cursor');
      searches.push([query, cursor, params.get('projectId')]);
      if (query === 'extraordinary') return json({ matches: ['-', '\u2010', '\u00ad'].map(hyphen => ({ ...match, text: 'An extraor' + hyphen + '\ndinary migration.' })), nextCursor: null, indexing: null });
      if (query === 'archived') return json({ matches: [hash, null].map((pdfHash, index) => ({ ...match, stale: true, pdfHash,
        workId: index ? 'missing' : 'work', noteId: note.id, text: 'Archived note ' + index })), nextCursor: null, indexing: null });
      if (query === 'importing') return json({ matches: importing ? [] : [match], indexing: null, nextCursor: null });
      if (query === 'pending') {
        const progress = indexing ? { done: 2, total: 6 } : null;
        if (cursor === 'old' && expiredCursors < 4) {
          expiredCursors++;
          return json({ code: 'LIBRARY_CURSOR_EXPIRED' }, 409);
        }
        if (cursor === 'new') return json({ matches: [{ ...match, text: 'Inserted ahead of the focused row' }], indexing: null, nextCursor: 'last' });
        if (cursor) return json({ matches: [{ ...match, text: 'Second batch' }], indexing: progress, nextCursor: null });
        const matches = Array.from({ length: 18 }, (_, i) => ({ ...match, workId: 'pending' + i, text: 'Pending ' + i }));
        if (!indexing) matches.unshift({ ...match, text: 'New result' });
        return json({ matches, nextCursor: indexing ? 'old' : 'new', indexing: progress });
      }
      if (query === 'late') { await delayed.promise; return json({ matches: [{ ...match, text: 'Stale text' }], indexing: null, nextCursor: null }); }
      if (query === 'absent') return json({ matches: [], indexing: null, nextCursor: null });
      if (query === 'failed' && !fail) { fail = true; return json({ error: 'Offline' }, 503); }
      if (query === '迁徙') return json({ matches: [{ ...match, noteId: note.id, text: note.comment }], indexing: null, nextCursor: null });
      if (cursor) return json({ matches: [{ ...match, text: 'Final coastal passage.' }], indexing: null, nextCursor: null });
      return json({ matches: Array.from({ length: 18 }, (_, i) => ({ ...match, text: note.quote + ' ' + (i + 1) })), nextCursor: '2+next', indexing: { done: 2, total: 6 } });
    }
    if (path === '/library/works/work') return json(item);
    if (path === '/library/works/missing') return json({ ...item, id: 'missing', title: 'A work without a PDF', pdf: null });
    if (path === '/library/works/uncited/bibliography') {
      if (scenario === 'suggestions') {
        assert.equal(req.method(), 'GET');
        report.suggestions = [];
        return json({ error: 'Work removed.' }, 404);
      }
      if (req.method() === 'GET') return json({ projectId: 'p', files: ['refs.bib'], existing: [{ file: 'refs.bib', key: 'other' }], key: 'chen2', bibtex: '' });
      appends.push(req.postDataJSON());
      report.suggestions = [];
      return json({ code: 'STALE_SUGGESTION', error: 'Stale' }, 409);
    }
    if (path === '/library/works/uncited') return json({ ...item, id: 'uncited', title: 'Survey of migratory birds', citedBy: [] });
    if (path.endsWith('/notes')) return json({ notes: [scenario === 'replaced' ? { ...note, placement: null, pdfHash: 'a'.repeat(64) } : note, { ...note, id: 'n2', page: 0, comment: '', zotero: { state: 'synced', type: 'highlight' } }].slice(deleted ? 1 : 0) });
    if (path.includes('/pdfs/')) return route.fulfill({ contentType: 'application/pdf', body: pdf });
    if (path === '/projects/p/library') { reports++; return json(report); }
    if (path === '/projects/q/library') return json({ ...report, entries: [], suggestions: [], citations: [] });
    if (path === '/projects/p/citations/evidence') {
      if (req.method() === 'DELETE') {
        assert.deepEqual(Object.fromEntries(params), { id: 's', key: 'chen' });
        sentence.findings = {};
        return json({});
      }
      writes.push(req.postDataJSON());
      const code = refusals.shift();
      if (code === 'STALE_NOTE') { note.updatedAt++; note.comment = 'Edited elsewhere ' + note.updatedAt; }
      if (code === 'GONE') { deleted = true; return json({ error: 'Choose a reading note on the cited work.' }, 400); }
      if (code) return json({ error: 'Changed', code }, 409);
      sentence.findings = { chen: finding };
      return json(finding);
    }
    return json({});
  });
  try {
    await page.goto(base);
    if (!await page.locator('.library-page').count()) await page.locator('.sidebar .library-link').click();
    const search = page.getByRole('searchbox', { name: 'Search works' });
    const evidence = page.getByRole('menuitem', { name: 'Use as evidence…' });
    const menu = () => page.locator('.reading-list li[data-active]').getByRole('button', { name: 'Note actions' }).click();
    const useEvidence = async () => { await menu(); await evidence.click(); };
    const results = page.locator('.passage-results');
    const mode = async name => {
      await button('Search in').click();
      await page.getByRole('menuitemradio', { name, exact: true }).press('Enter');
    };
    const references = async () => {
      if (await page.locator('.library-browser,.library-nav').count()) await page.locator('.sidebar .papers-link').click();
      await page.locator('.sidebar .references-link').click();
      if (report.entries.length) await page.getByRole('row', { name: /Coastal bird counts/ }).first().click();
    };
    const passages = async query => {
      await search.fill(query);
      await mode('Everything');
    };
    if (scenario === 'progress') {
      await passages('pending');
      await expect(results).toContainText('Reading PDFs');
      await bothSizes('indexing');
      await results.evaluate(el => { el.scrollTop = el.scrollHeight; });
      const target = results.getByRole('button', { name: /Second batch/ });
      await target.focus();
      assert.equal(expiredCursors, 4);
      const y = (await target.boundingBox()).y;
      indexing = false;
      await expect(results).toContainText('New result', { timeout: 6500 });
      await expect(results).not.toContainText('Reading PDFs');
      await expect(target).toBeFocused();
      assert.ok(Math.abs((await target.boundingBox()).y - y) < 2);
      assert.ok(searches.some(([, cursor]) => cursor === 'last'));
      await bothSizes('refreshed');
      importing = true;
      await search.fill('importing');
      await expect(results).toContainText('Importing');
      await bothSizes('importing');
      await mode('All Fields & Tags');
      await expect(page.locator('.library-page-head')).toContainText('Importing');
      await bothSizes('importing-works');
      await mode('Everything');
      await expect(results).toContainText('Importing');
      importing = false;
      await expect(results).toContainText(note.quote, { timeout: 6500 });
      await expect(results).not.toContainText('Importing');
      const idle = [searches.length, statusReads];
      await page.waitForTimeout(2000);
      assert.deepEqual([searches.length, statusReads], idle);
      return;
    }
    if (scenario === 'query') {
      await passages('extraordinary');
      await expect(results.locator('mark')).toHaveText(['extraor-\ndinary', 'extraor\u2010\ndinary', 'extraor\u00ad\ndinary']);
      await bothSizes('hyphen');
      const limit = '𠮷'.repeat(1000), long = limit + '界';
      await search.fill(long);
      await expect(search).toHaveValue(long);
      await expect(search).toHaveAttribute('aria-invalid', 'true', { timeout: 2000 });
      await expect(page.getByText(/1,000 characters/)).toBeVisible();
      await bothSizes('long');
      await search.fill(limit);
      await expect.poll(() => searches.at(-1)?.[0]).toBe(limit);
      await expect.poll(() => requests.at(-1)).toBe(limit);
      await references();
      const cited = page.getByRole('searchbox', { name: 'Search works' });
      await mode('Everything');
      await cited.fill(long);
      await expect(cited).toHaveValue(long);
      await expect(cited).toHaveAttribute('aria-invalid', 'true');
      await expect(page.getByText(/1,000 characters/)).toBeVisible();
      await bothSizes('long-cited');
      const before = searches.length;
      await cited.fill(limit);
      await expect.poll(() => searches.slice(before).some(([q, , id]) => q === limit && id === paper.id)).toBe(true);
      await expect(cited).not.toHaveAttribute('aria-invalid', 'true');
      assert.ok([...requests, ...searches.map(([q]) => q)].every(q => !q || Array.from(q).length <= 1000));
      return;
    }
    if (scenario === 'replaced') {
      await passages('archived');
      await expect(results.getByText(/Location unavailable/)).toHaveCount(2);
      await bothSizes('archived');
      await results.getByRole('button').first().click();
      await expect(page.locator('.reading-row[aria-current]')).toContainText('Location unavailable');
      await expect(page.locator('.library-reader .textLayer span').first()).toBeVisible();
      await menu(); await expect(evidence).toHaveCount(0, { timeout: 1000 }); await page.keyboard.press('Escape');
      await expect(page.locator('.library-reader .source-mark')).toHaveCount(0);
      await bothSizes('replaced');
      await page.getByRole('tab', { name: 'My Library' }).click();
      await results.getByRole('button').last().click();
      await expect(page.locator('.library-reader:visible')).toHaveCount(0);
      await expect(page.getByRole('heading', { name: 'A work without a PDF' })).toBeVisible();
      await bothSizes('missing');
      await button('Back to Library').click();
      await expect(results.getByRole('button').last()).toBeFocused();
      return;
    }
    if (scenario === 'suggestions') {
      // The work is already in the bibliography. The same suggestion now
      // refers to another PDF, so the old quote must never reach an agent.
      report.suggestions = [{ ...proposal, workId: undefined }];
      await references();
      await expect(page.locator('.work-marks .library-dots').first()).toHaveAccessibleName('Could cite 1');
      const ask = button('Ask an agent to cite it');
      await expect(ask).toBeVisible();
      report.suggestions = [{ ...proposal, workId: undefined, pdf: 'a'.repeat(64), line: 23 }];
      await ask.click();
      const expired = page.getByText('This suggestion no longer applies.');
      await expect(expired).toBeVisible();
      const location = page.getByRole('button', { name: /Open source editor.*main\.tex:23/ });
      await expect(location).toBeVisible();
      await bothSizes('changed-pdf');
      await location.click();
      await expect(page.locator('.source-panel .cm-source-flash')).toContainText(proposal.sentence);
      await page.locator('.sidebar .library-link').click();
      await expect(expired).toHaveCount(0);
      // The work disappears after reading the report, before a write.
      report.suggestions = [proposal];
      await references();
      await page.locator('.reference-issues summary').filter({ hasText: '1 could cite' }).click();
      await button('Add and ask an agent to cite it').click();
      await expect(expired).toBeVisible();
      await expect(page.getByText('1 could cite')).toHaveCount(0);
      assert.equal(appends.length, 0);
      assert.ok(!(await page.evaluate(() => localStorage.getItem('papilot:new-task')))?.includes(proposal.sentence));
      await page.locator('.project-switcher').click();
      await page.getByRole('menuitemradio', { name: 'Unrelated paper' }).click();
      await expect(page.locator('.project-switcher')).toContainText('Unrelated paper');
      await expect(expired).toHaveCount(0);
      return;
    }
    if (scenario === 'empty') {
      report.uncited = 1;
      report.entries = [];
      report.citations = [];
      await references();
      await expect(button('Check citations')).toBeVisible({ timeout: 3000 });
      await bothSizes('empty');
      const refresh = () => page.evaluate(() => window.dispatchEvent(new Event('papilot:evidence')));
      report.suggestions = [proposal];
      await refresh();
      const proposals = page.locator('.reference-issues summary');
      await proposals.click();
      await expect(page.getByText('Survey of migratory birds', { exact: true })).toBeVisible();
      await bothSizes('first');
      await proposals.click();
      report.suggestions.push({ ...proposal, id: 'another' });
      await refresh();
      await expect(proposals).toHaveText('2 could cite');
      await expect(page.locator('.reference-issues[open]')).toHaveCount(0);
      report.suggestions = [];
      report.bibs = [];
      await page.reload();
      await references();
      await expect(button('Check citations')).toBeVisible({ timeout: 3000 });
      return;
    }
    if (scenario === 'locations' || scenario === 'stale') {
      sentence.findings.chen = { ...finding, stale: scenario === 'stale', evidence: [
        { ...finding.evidence[0], quote: '', kind: 'region' },
        { ...finding.evidence[0], quote: '', kind: 'sticky', comment: 'High tide' },
      ] };
      await references();
      const claim = page.locator('.library-claim').first();
      await expect(claim).toContainText('Your evidence');
      if (!(await claim.locator('details').evaluate(e => e.open))) await claim.locator('summary').click();
      if (scenario === 'locations') {
        await expect(claim.getByRole('button', { name: 'Area on p. 2' })).toBeVisible({ timeout: 2000 });
        await expect(claim.getByRole('button', { name: /High tide/ })).toBeVisible();
        await bothSizes('locations');
        return;
      }
      await expect(button('Check citations')).toHaveCount(0, { timeout: 2000 });
      await expect(claim).not.toContainText('check again');
      await expect(button('Remove evidence', claim)).toBeVisible();
      await bothSizes('earlier');
      await button('Choose new evidence', claim).click();
      await expect(page.locator('.reading-row').first()).toBeVisible();
      await page.locator('.reading-row').first().click();
      await menu(); await expect(evidence).toBeEnabled();
      return;
    }
    await expect(page.getByText('No works yet')).toBeVisible();
    await expect(button('Import from Zotero')).toHaveCount(0);
    old = false;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await button('Import from Zotero').click();
    const settings = page.locator('.library-settings');
    const mine = settings.getByRole('switch', { name: /My Library/ });
    await expect(mine).not.toBeChecked();
    await expect(settings.getByRole('switch', { name: 'Use PDFs from Zotero' })).not.toBeChecked();
    await mine.press('Space');
    await expect(settings.getByText('Import unavailable.')).toBeVisible();
    await mine.click();
    await expect(settings.getByText('Importing 1 of 3…')).toBeVisible();
    await shot('import-progress');
    await expect(settings.getByText(/2 annotations waiting/)).toBeVisible();
    await expect(settings.getByText(/Zotero is saving/)).toBeVisible();
    await expect(settings.getByText(/some of your groups/)).toBeVisible();
    await expect(mine).toBeChecked();
    await size(820, 'light');
    await settings.getByText(/Zotero is saving/).scrollIntoViewIfNeeded();
    await shot('import-narrow');
    await size(390, 'dark');
    await settings.getByText(/Zotero is saving/).scrollIntoViewIfNeeded();
    await shot('import-phone-dark');
    await page.keyboard.press('Escape');
    await size(1360, 'light');
    await page.locator('.works-window .library-item').first().click();
    await button('More work actions').click();
    const links = page.getByRole('menuitem', { name: /Open in Zotero/ });
    await expect(links).toHaveCount(2);
    assert.deepEqual(await links.evaluateAll(items => items.map(a => a.href)), item.zotero.slice(0, 2).map(entry => entry.url));
    await page.keyboard.press('Escape');
    const input = page.getByRole('searchbox', { name: 'Search works' });
    await input.fill('coastal');
    await expect(page.getByText('300 works')).toBeVisible();
    assert.equal(searches.length, 0);
    await mode('Everything');
    const list = page.locator('.passage-results');
    await expect(list).toContainText('Reading PDFs');
    await expect(list.locator('mark').first()).toHaveText('coastal');
    await shot('passages');
    await list.getByRole('button').first().press('ArrowDown');
    await expect(list.getByRole('button').nth(1)).toBeFocused();
    await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
    const last = list.getByRole('button', { name: /Final coastal/ });
    await expect(last).toBeVisible();
    assert.ok(searches.some(([, cursor]) => cursor === '2+next'));
    await last.focus();
    const top = await list.evaluate(el => el.scrollTop);
    await last.press('Enter');
    await expect(page.locator('.library-reader .source-mark')).toBeInViewport();
    await shot('passage-pdf');
    await page.getByRole('tab', { name: 'My Library' }).click();
    await expect(last).toBeFocused();
    await expect(input).toHaveValue('coastal');
    assert.ok(Math.abs(await list.evaluate(el => el.scrollTop) - top) < 2);
    await input.fill('late');
    await expect.poll(() => searches.some(([q]) => q === 'late')).toBe(true);
    await expect(list).toContainText('Searching PDFs');
    await input.fill('absent');
    await expect(list).toContainText('No matching passages');
    delayed.resolve();
    await input.fill('failed');
    await expect(list.getByRole('alert')).toBeVisible();
    await button('Retry', list).click();
    await expect(list.locator('li')).toHaveCount(18);
    await size(820, 'dark');
    await input.fill('迁徙');
    await expect(list.locator('mark')).toHaveText('迁徙');
    await expect(list).not.toContainText('Stale text');
    await shot('note-narrow-dark');
    await size(390, 'light');
    await list.getByRole('button', { name: /Note/ }).click();
    await expect(page.locator('.note-tag.active')).toBeInViewport();
    await page.locator('.reading-toggle').click();
    const sheet = page.locator('.reading-sheet');
    await expect(sheet).toContainText('no longer synced');
    await shot('notes-phone');
    await useEvidence();
    const dialog = page.getByRole('dialog', { name: 'Use as evidence' });
    await button('Choose a paper…', dialog).click();
    await expect(dialog.getByRole('option')).toHaveCount(1);
    await dialog.getByRole('combobox').press('Enter');
    await expect(dialog).toContainText(sentence.sentence.split(' [')[0]);
    await expect(dialog.getByRole('radio')).toHaveCount(0);
    await button('Supported', dialog).click();
    await expect(dialog.getByRole('alert')).toContainText('This note changed');
    // Reopened, the dialog holds the note as it is now.
    await button('Close', dialog).click();
    await useEvidence();
    await button('Choose a paper…', dialog).click();
    await dialog.getByRole('combobox').press('Enter');
    await button('Supported', dialog).click();
    await expect(dialog.getByRole('alert')).toContainText('The PDF changed');
    await shot('stale-phone');
    await button('Partly supported', dialog).click();
    await expect(dialog).toHaveCount(0);
    assert.deepEqual(writes, [['supported', 1], ['supported', 2], ['partial', 2]].map(([verdict, noteUpdatedAt]) =>
      ({ id: 's', key: 'chen', noteId: note.id, noteUpdatedAt, pdfHash: hash, verdict })));
    await page.keyboard.press('Escape');
    await button('My Library').click();
    await size(1360, 'light');
    await references();
    const claim = page.locator('.library-claim').first();
    await expect(claim).toContainText('Your evidence');
    await expect(claim.getByText('Dismiss')).toHaveCount(0);
    await expect(button('Check citations')).toHaveCount(0);
    await expect(page.locator('.library-cover canvas')).toBeVisible();
    await shot('author');
    await button('Remove evidence', claim).click();
    await expect(page.getByRole('row', { selected: true })).toHaveCount(1);
    await expect(claim).toContainText('Not checked');
    await expect(button('Check citations')).toBeVisible();
    report.citations.push({ ...sentence, id: 'other', line: 9, sentence: '候鸟在潮间带觅食 [chen]。' });
    await button('Open PDF').click();
    // Only the chosen note offers it: a list of imported highlights stays readable.
    await expect(button('Use as evidence…')).toHaveCount(0);
    await page.locator('.reading-row').first().click();
    await menu(); await expect(evidence).toHaveCount(1);
    await evidence.press('Enter');
    await expect(dialog.getByRole('radio')).toHaveCount(2);
    await expect(button('Choose a paper…', dialog)).toHaveCount(0);
    await dialog.getByRole('radio').last().press('Space');
    await shot('sentences');
    await button('Supported', dialog).press('Enter');
    await expect(dialog).toHaveCount(0);
    assert.deepEqual(writes.at(-1), { id: 'other', key: 'chen', noteId: note.id, noteUpdatedAt: 2, pdfHash: hash, verdict: 'supported' });
    // An editor opened from the mark follows its note after a refusal.
    const editor = page.locator('.reading-editor');
    await page.locator('.note-tag').last().click();
    const refused = async (code, message) => {
      refusals.push(code);
      await useEvidence();
      await dialog.getByRole('radio').last().press('Space');
      await button('Supported', dialog).click();
      await expect(dialog.getByRole('alert')).toContainText(message);
      await button('Close', dialog).click();
    };
    await refused('STALE_NOTE', 'This note changed');
    await expect(editor.locator('textarea')).toHaveValue('Edited elsewhere 3');
    // References behind the reader must learn about the new PDF as well.
    const reads = reports;
    refusals.push('STALE_PDF');
    await useEvidence();
    await dialog.getByRole('radio').last().press('Space');
    const before = reports;
    assert.ok(before > reads, 'the dialog reads the bibliography');
    await button('Supported', dialog).click();
    await expect(dialog.getByRole('alert')).toContainText('The PDF changed');
    await expect.poll(() => reports).toBeGreaterThan(before);
    assert.deepEqual([writes.at(-2).noteUpdatedAt, writes.at(-1).noteUpdatedAt], [2, 3]);
    await button('Close', dialog).click();
    // Edits that are not saved yet stay, whatever happened to the note.
    await editor.locator('textarea').fill('My own words');
    await menu(); await expect(evidence).toBeDisabled(); await page.keyboard.press('Escape');
    await editor.locator('textarea').fill('Edited elsewhere 3');
    await refused('GONE', 'Choose a reading note');
    await expect(editor).toHaveCount(0);
    deleted = false;
    // A proposed key may coincide with a cited work. Use the suggestion's    // identity and PDF when opening its passage.
    report.suggestions = [proposal];
    await button('Back to References').click();
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.locator('.reference-issues summary').filter({ hasText: '1 could cite' }).click();
    await expect(page.getByText('Survey of migratory birds', { exact: true })).toBeVisible();
    await expect(page.getByText('Not yet in this paper’s bibliography.')).toBeVisible();
    await expect(button('Add and ask an agent to cite it')).toBeEnabled();
    await shot('suggestion');
    await page.locator('.library-evidence').first().click();
    await expect(page.locator('.library-reader .source-mark')).toBeInViewport();
    await button('Back to References').click();
    await expect(page.locator('.library-evidence').first()).toBeFocused();
    await button('Add and ask an agent to cite it').click();
    await expect.poll(() => appends.length, { timeout: 3000 }).toBe(1);
    assert.deepEqual(appends[0].suggestion, { id: 'suggestion', pdf: hash });
    await expect(page.getByText('This suggestion no longer applies.')).toBeVisible();
    await expect(button('1 could cite')).toHaveCount(0);
    assert.ok(!(await page.evaluate(() => localStorage.getItem('papilot:new-task')))?.includes('Flocks gather'));
    await bothSizes('expired');
    assert.deepEqual(errors, []);
    console.log('PASS: import, item links, PDF and note search, reader navigation, author evidence and withdrawal.');
  } catch (error) {
    await shot('failure');
    console.error(await page.locator('body').innerText().then(text => text.slice(-750)), errors);
    throw error;
  } finally {
    delayed.resolve();
    await context.close();
    assert.deepEqual(errors, []);
  }
}
