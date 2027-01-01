import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium } from '../engine/node_modules/playwright/index.mjs';

// The Library against a fixture server. Its header counts the works with a
// PDF and the citations checked against them; a work without a PDF gets one
// from its Add PDF button, and a dropped file that names no entry is
// reported. A selected work shows the sentences citing it with their
// verdicts; an evidence quote opens the PDF at its lines and Back returns to
// the quote; Dismiss forgets a finding and Not this work takes a PDF away.
// The search finds works by author. Settings shows the Zotero library PDFs
// come from, connects a Zotero account and turns Zotero off on the server.
// The works still without a PDF, and the citations, go to an agent as task
// drafts. In a narrow window the list and the work take turns.
const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const state = { version: '0.13.0', csrf: 'fixture', projects: [{ id: 'paper', name: 'Fixture paper', path: '/papers/fixture', createdAt: 1 }], tasks: [], requests: [], runtime: { connected: true, authenticated: false, account: null, error: null, models: [] } };
const git = { branch: 'main', upstream: null, ahead: 0, behind: 0, files: [], head: null };
const hash = 'a'.repeat(64), added = 'b'.repeat(64);
const entry = (key, title, author, extra = []) => ({ id: `refs.bib#${key}`, file: 'refs.bib', key, type: 'article', fields: [{ name: 'title', value: title }, { name: 'author', value: author }, { name: 'year', value: '1990' }, ...extra], lines: [1, 5], cited: [{ file: 'main.tex', line: 3, section: '1 Introduction' }] });
const supported = { verdict: 'supported', note: 'The book gives the line-breaking algorithm.', evidence: [{ quote: 'TeX breaks paragraphs into lines with a total-fit algorithm.', page: 1, marks: [{ page: 1, rect: [0.1, 0.1, 0.9, 0.16] }] }], pdf: hash, checkedAt: 1 };
const report = {
  bibs: ['refs.bib'], absent: [], missing: [], duplicates: [], similar: [], all_cited: false, checks: {}, pending: 0, confirmed: {}, uncited: 1, suggestions: [],
  entries: [entry('knuth', 'The TeXbook', "Donald E. Knuth and Andr{\\'a}s Kov{\\'a}cs"), entry('wadler', 'Linear types can change the world!', 'Philip Wadler', [{ name: 'doi', value: '10.1000/open' }])],
  library: { pending: 0, entries: {
    'refs.bib#knuth': { workId: 'knuth', pdf: { hash, source: 'author', pages: 1, text: 'ready' }, find: null, landing: null },
    'refs.bib#wadler': { workId: 'wadler', pdf: null, find: null, landing: 'https://doi.org/10.1000/open' },
  } },
  citations: [
    { id: 's1', keys: ['knuth'], file: 'main.tex', line: 3, section: '1 Introduction', sentence: 'TeX breaks paragraphs into lines optimally [knuth].', findings: { knuth: supported } },
    { id: 's2', keys: ['wadler', 'knuth'], file: 'main.tex', line: 3, section: '1 Introduction',
      locations: [{ key: 'wadler', line: 3 }, { key: 'knuth', line: 4 }], sentence: 'Linear values can be updated in place [wadler, knuth].', findings: {} },
  ],
};
let zotero = { local: { chosen: null, state: 'ready', dataDir: '/Users/researcher/Zotero', items: 1204, withPdf: 873, citationKeys: 1204 }, account: null, use: true };
let openalex = { configured: false, savedAt: null, budget: null, problem: null };
const openalexBudget = { dailyBudgetUsd: 1, dailyUsedUsd: 0.25, dailyRemainingUsd: 0.75, prepaidRemainingUsd: 0, resetsAt: '2026-12-17T00:00:00.000Z' };
const account = { username: 'researcher', libraries: [{ name: null, items: 310, withPdf: 288, citationKeys: 12 }, { name: 'Lab', items: 40, withPdf: 31, citationKeys: 0 }], syncing: false, synced: Date.UTC(2026, 10, 23, 9, 30), problem: null };
const reportB = {
  bibs: ['refs.bib'], absent: [], missing: [], duplicates: [], similar: [], all_cited: false, checks: {}, pending: 0, confirmed: {}, uncited: 0, suggestions: [],
  entries: [entry('lamport', 'LaTeX: A Document Preparation System', 'Leslie Lamport')],
  library: { pending: 0, entries: { 'refs.bib#lamport': { workId: 'lamport', pdf: { hash, source: 'author', pages: 1, text: 'ready' }, find: null, landing: null } } },
  citations: [],
};
let forgetGate = null, releaseForget = null, forgetShouldFail = false;
let checkGate = null, releaseCheck = null, checkShouldFail = false;
let copyGate = null, releaseCopy = null, manuscriptBGate = null, releaseManuscriptB = null;
let stalePaperManuscriptRequests = 0;
const reviewNote = { id: 'rev-note-1', projectId: 'paper', key: 'rev-key', page: 0, rect: [0.1, 0.1, 0.4, 0.14], rects: [[0.1, 0.1, 0.4, 0.14]], quote: 'Outline', comment: 'Clarify claim', source: null, createdAt: 1, aiReview: { taskId: 'review-a', agent: 'codex' } };
let waitingForPdf = false;
let longKey = false;
const checks = [], shows = [], searches = [], uploads = [], removals = [], forgotten = [], errors = [], keys = [], openalexKeys = [], finds = [], switched = [], looks = [], located = [];
let quickModel = { agent: 'deepseek', model: 'deepseek/deepseek-v4.1-flash-ultrafast', effort: null };
const shots = process.env.PAPILOT_INTERFACE_SHOTS || 'test-results';
fs.mkdirSync(shots, { recursive: true });
try {
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1280, height: 800 } });
  await context.route('**/api/**', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.pathname === '/api/library/collections') return route.fulfill({ json: { collections: [{ id: 'books', name: 'Books', parentId: null }] } });
    if (url.pathname.endsWith('/read') && request.method() === 'POST') return route.fulfill({ json: {} });
    if (url.pathname.startsWith('/api/library/works')) {
      const id = url.pathname.split('/')[4];
      if (url.pathname.includes('/pdfs/')) return route.fulfill({ contentType: 'application/pdf', body: fs.readFileSync('tests/fixtures/outline.pdf') });
      if (url.pathname.endsWith('/notes')) {
        const linked = report.library.entries['refs.bib#' + id]?.pdf;
        const mark = { page: 0, rect: [0.1, 0.1, 0.8, 0.15] };
        return route.fulfill({ json: { notes: id !== 'knuth' ? [] : [{ ...mark, pdfHash: hash, workId: id, id: 'highlight',
          quote: 'Optimal line breaks', comment: '', kind: 'note', createdAt: 1, updatedAt: 1,
          placement: linked?.hash === added ? { ...mark, pdfHash: added, page: 1 } : undefined }] } });
      }
      const make = (id, title, pdf) => ({ id, title, authors: ['Author'], type: 'article', year: 2025, venue: null, doi: null, arxiv: null, url: null,
        fields: {}, collections: [], notes: 0, lastRead: null, trashedAt: null, tags: ['Typesetting'], source: { kind: 'pdf' }, createdAt: 1, updatedAt: 1, pdf, citedBy: [], collectedFor: [{ id: 'paper', name: 'Fixture paper' }] });
      const collected = make('collected', 'Notes on typography', waitingForPdf ? null : { hash, source: 'author', pages: 1, text: 'ready' });
      collected.collections = ['books'];
      const cited = { ...make('knuth', 'The TeXbook', report.library.entries['refs.bib#knuth'].pdf),
        authors: ['Donald E. Knuth', 'András Kovács'], notes: 1, citedBy: [
          { id: 'paper', name: 'Fixture paper', keys: [longKey ? 'knuth1984texbook' : 'knuth'], locations: [
            { file: 'main.tex', line: 3, section: '1 Introduction', page: longKey ? 12 : 2 },
            { file: 'main.tex', line: 4, section: '1 Introduction', page: longKey ? 14 : 4 },
            ...(longKey ? [{ file: 'main.tex', line: 6, section: '2 Further work', page: 16 }] : []),
          ] },
          { id: 'another', name: 'Other manuscript', keys: ['tex'], locations: [{ file: 'intro.tex', line: 16, section: '2 Methods', page: 7 }] },
        ], collectedFor: [] };
      const wadler = { ...make('wadler', 'Linear types can change the world!', report.library.entries['refs.bib#wadler'].pdf),
        authors: ['Philip Wadler'], citedBy: [{ id: 'paper', name: 'Fixture paper', keys: ['wadler'], locations: [{ file: 'chapters/experimental-methodology/results.tex', line: 123, section: '1 Introduction' }] }], collectedFor: [] };
      const other = { ...make('lamport', 'LaTeX: A Document Preparation System', reportB.library.entries['refs.bib#lamport'].pdf),
        citedBy: [{ id: 'paper-b', name: 'Second paper', keys: ['lamport'] }], collectedFor: [] };
      const relation = url.searchParams.get('relation');
      const works = url.searchParams.get('projectId') === 'paper-b' ? [other] : url.searchParams.get('q') === 'wadler' ? [wadler]
        : relation === 'collected' ? [collected] : relation === 'cited' ? [cited, wadler] : [collected, cited, wadler];
      if (id) return route.fulfill({ json: works.find(work => work.id === id) ?? make(id, id, report.library.entries['refs.bib#' + id]?.pdf ?? null) });
      return route.fulfill({ json: { works, total: works.length, unavailable: [], nextCursor: null } });
    }
    if (url.pathname === '/api/library/tags') return route.fulfill({ json: { tags: [{ name: 'Typesetting', works: 2 }] } });
    if (url.pathname === '/api/projects/paper-b/library') return route.fulfill({ json: reportB });
    if (url.pathname === '/api/projects/paper/library') {
      looks.push(url.search);
      if (url.searchParams.has('poll') && waitingForPdf) { waitingForPdf = false; report.library.pending = 0; }
      return route.fulfill({ json: report });
    }
    if (url.pathname === '/api/projects/paper/library/find' && request.method() === 'POST') {
      const body = request.postDataJSON();
      finds.push(body);
      report.library.entries['refs.bib#wadler'] = { workId: 'wadler', pdf: null, find: 'paywalled', landing: 'https://doi.org/10.1000/open' };
      return route.fulfill({ json: report });
    }
    if (url.pathname === '/api/projects/paper/library/pdf' && request.method() === 'POST') {
      const target = url.searchParams.get('entry');
      uploads.push({ target, name: decodeURIComponent(request.headers()['x-papilot-filename'] || ''), bytes: request.postDataBuffer()?.length ?? 0 });
      if (!target) return route.fulfill({ json: { entry: null } });
      report.library.entries[target] = { workId: target.split('#')[1], pdf: { hash: added, source: 'author', pages: 1, text: 'ready' }, find: null, landing: null };
      return route.fulfill({ json: { entry: target, hash: added } });
    }
    if (url.pathname === '/api/projects/paper/library/remove' && request.method() === 'POST') {
      const { entry: target } = request.postDataJSON();
      removals.push(target);
      report.library.entries[target] = { workId: target.split('#')[1], pdf: null, find: 'paywalled', landing: 'https://doi.org/10.1000/open' };
      return route.fulfill({ json: { ok: true } });
    }
    if (url.pathname === '/api/projects/paper/citations/forget' && request.method() === 'POST') {
      const { id, key } = request.postDataJSON();
      forgotten.push([id, key]);
      if (forgetGate) await forgetGate;
      if (forgetShouldFail) return route.fulfill({ status: 400, json: { error: 'Paper A forget failed' } });
      delete report.citations.find(sentence => sentence.id === id).findings[key];
      return route.fulfill({ json: report });
    }
    if (url.pathname === '/api/library/search') {
      searches.push(url.searchParams.get('q'));
      assert.equal(url.searchParams.get('projectId'), 'paper');
      return route.fulfill({ json: { matches: url.searchParams.get('q') === 'total-fit' ? [{ workId: 'knuth', title: 'The TeXbook', authors: ['Knuth'], year: 1990, pdfHash: hash, page: 1, text: 'TeX breaks paragraphs into lines with a total-fit algorithm.', marks: [{ page: 1, rect: [0.1, 0.1, 0.9, 0.16] }] }] : [], nextCursor: null } });
    }
    if (url.pathname === '/api/quick-model') return route.fulfill({ json: { choice: quickModel } });
    if (url.pathname === '/api/citation-checks' && request.method() === 'POST') {
      const body = request.postDataJSON();
      checks.push(body);
      if (checkGate) await checkGate;
      if (checkShouldFail) return route.fulfill({ status: 400, json: { error: 'Paper A citation check failed' } });
      const task = { id: body.id, projectId: 'paper', name: 'c-' + body.id, title: body.title, titleSource: 'prompt', instructions: '', mode: 'citations', worktree: '', threadId: null, turnId: null, model: null, status: 'idle', createdAt: 5, updatedAt: 5, feedbackCursor: 0, error: null, review: null,
        citationCheck: { show: false, state: { running: false, stopping: false, done: 1, total: 1, failed: 0, model: 'DeepSeek V4.1 Flash UltraFast', error: null, finishedAt: 6 } } };
      state.tasks = [task];
      report.citations[1].findings.knuth = { verdict: 'partial', note: 'The book breaks lines optimally but says nothing of linear values.', evidence: supported.evidence, pdf: hash, checkedAt: 7, by: 'DeepSeek V4.1 Flash UltraFast', task: body.id };
      return route.fulfill({ json: task });
    }
    if (url.pathname === '/api/tasks/review-a/ai-review') return route.fulfill({ json: { key: 'rev-key', notes: [reviewNote] } });
    if (url.pathname === '/api/tasks/review-a/ai-review/pdf') return route.fulfill({ contentType: 'application/pdf', body: fs.readFileSync('tests/fixtures/outline.pdf') });
    if (url.pathname === '/api/tasks/review-a/ai-review/words') return route.fulfill({ json: { page: Number(url.searchParams.get('page') || 0), words: [] } });
    if (url.pathname === '/api/tasks/review-a/ai-review/rev-note-1/copy' && request.method() === 'POST') {
      if (copyGate) await copyGate;
      return route.fulfill({ json: { note: { ...reviewNote, aiReview: { ...reviewNote.aiReview, copiedTo: 'copied-1' } } } });
    }
    if (/^\/api\/tasks\/[^/]+\/citations\/show$/.test(url.pathname) && request.method() === 'POST') {
      shows.push(request.postDataJSON().show);
      state.tasks = state.tasks.map(task => ({ ...task, citationCheck: { ...task.citationCheck, show: request.postDataJSON().show } }));
      return route.fulfill({ json: state.tasks[0] });
    }
    if (/^\/api\/projects\/[^/]+\/library\/pdfs\//.test(url.pathname)) return route.fulfill({ contentType: 'application/pdf', body: fs.readFileSync('tests/fixtures/outline.pdf') });
    if (url.pathname === '/api/library/zotero') return route.fulfill({ json: zotero });
    if (url.pathname === '/api/library/zotero/account' && request.method() === 'POST') {
      const { key } = request.postDataJSON();
      keys.push(key);
      if (key !== 'GOODKEY123') return route.fulfill({ status: 400, json: { error: 'Zotero does not accept this key. Check it and try again.' } });
      zotero = { ...zotero, account };
      return route.fulfill({ json: zotero });
    }
    if (url.pathname === '/api/library/zotero/account/remove' && request.method() === 'POST') { zotero = { ...zotero, account: null }; return route.fulfill({ json: zotero }); }
    if (url.pathname === '/api/library/zotero/location' && request.method() === 'POST') {
      const { dataDir } = request.postDataJSON();
      located.push(dataDir);
      if (dataDir && !dataDir.endsWith('Zotero')) return route.fulfill({ status: 400, json: { error: 'This folder has no zotero.sqlite. Choose Zotero\'s data directory, the folder with zotero.sqlite and storage.' } });
      zotero = { ...zotero, local: { ...zotero.local, chosen: dataDir, dataDir: dataDir ?? '/Users/researcher/Zotero' } };
      return route.fulfill({ json: zotero });
    }
    if (url.pathname === '/api/library/zotero/use' && request.method() === 'POST') { switched.push(request.postDataJSON().use); zotero = { ...zotero, use: request.postDataJSON().use }; return route.fulfill({ json: zotero }); }
    if (url.pathname === '/api/library/openalex') return route.fulfill({ json: openalex });
    if (url.pathname === '/api/library/openalex/key' && request.method() === 'POST') {
      const { key } = request.postDataJSON();
      openalexKeys.push(key);
      if (key !== 'OPENALEXKEY123') return route.fulfill({ status: 400, json: { error: 'OpenAlex does not accept this key. Check it and try again.' } });
      openalex = { configured: true, savedAt: Date.UTC(2026, 11, 16, 10, 0), budget: openalexBudget, problem: null };
      return route.fulfill({ json: openalex });
    }
    if (url.pathname === '/api/library/openalex/key/remove' && request.method() === 'POST') { openalex = { configured: false, savedAt: null, budget: null, problem: null }; return route.fulfill({ json: openalex }); }
    if (url.pathname === '/api/runtime/requirements') return route.fulfill({ json: readyRequirements });
    if (url.pathname === '/api/state') return route.fulfill({ json: state });
    if (url.pathname === '/api/updates') return route.fulfill({ json: { currentVersion: state.version, latestVersion: state.version, phase: 'idle' } });
    if (url.pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (url.pathname.endsWith('/skills')) return route.fulfill({ json: { skills: [] } });
    if (url.pathname === '/api/projects/paper-b/manuscript') {
      if (manuscriptBGate) await manuscriptBGate;
      return route.fulfill({ json: { git, build: { status: 'failed', error: 'Second paper preview ready' }, annotations: [] } });
    }
    if (url.pathname === '/api/projects/paper/manuscript/source') {
      const file = url.searchParams.get('file');
      const text = file === 'main.tex' ? '\n\nTeX breaks paragraphs \\cite{knuth}.' : '\n'.repeat(16) + 'Missing \\cite{lost}.';
      return route.fulfill({ json: { file, revision: 'fixture', text, base: text } });
    }
    if (url.pathname === '/api/projects/paper/manuscript') {
      if (manuscriptBGate) stalePaperManuscriptRequests++;
      return route.fulfill({ json: { git, build: { status: 'failed', error: 'Fixture preview' }, annotations: [] } });
    }
    if (url.pathname.endsWith('/manuscript')) return route.fulfill({ json: { git, build: { status: 'failed', error: 'Fixture preview' }, annotations: [] } });
    if (url.pathname.endsWith('/git')) return route.fulfill({ json: git });
    return route.fulfill({ json: {} });
  });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.server.address().port}`);
  // The paper’s References keep citation checks independent of Collected.
  const openReferences = () => page.locator('.sidebar .references-link').click();
  const rowFor = name => page.getByRole('row', { name });
  const knuth = rowFor(/The TeXbook/), wadler = rowFor(/Linear types/);
  const check = page.locator('.library-tools').getByRole('button', { name: 'Check citations', exact: true });
  await page.locator('.sidebar .references-link').click();
  const browserPage = page.locator('.library-browser');
  const filters = browserPage.locator('.reference-menu button[aria-haspopup]');
  const option = name => browserPage.getByRole('menuitemradio', { name, exact: true });
  await filters.getByText('3 works', { exact: true }).waitFor();
  assert.equal(await browserPage.locator('.library-tools').getByRole('tablist').count(), 0);
  await filters.press('ArrowDown');
  assert.equal(await option('All').getAttribute('aria-checked'), 'true');
  await page.keyboard.press('Escape');
  assert.ok(await filters.evaluate(button => button === document.activeElement));
  await browserPage.getByRole('row', { name: /The TeXbook/ }).click();
  await browserPage.getByRole('row', { name: /Notes on typography/ }).click({ modifiers: ['ControlOrMeta'] });
  assert.equal(await browserPage.getByRole('row', { selected: true }).count(), 2);
  await browserPage.getByRole('button', { name: 'Sort by Title' }).waitFor();
  await browserPage.getByRole('button', { name: 'More work actions' }).click();
  await page.getByRole('menuitem', { name: 'Add tags…' }).waitFor();
  await page.keyboard.press('Escape');
  await page.screenshot({ path: shots + '/library-references.png', animations: 'disabled' });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.setViewportSize({ width: 390, height: 844 });
  await filters.click();
  await check.waitFor();
  await page.getByRole('menuitem', { name: 'Find PDFs' }).waitFor();
  await page.screenshot({ path: shots + '/library-reference-menu-phone.png', animations: 'disabled' });
  await page.getByRole('menuitemradio', { name: 'Bibliography' }).click();
  await browserPage.getByRole('button', { name: /The TeXbook/ }).waitFor();
  assert.equal(await browserPage.locator('.library-item').count(), 2);
  await page.setViewportSize({ width: 320, height: 700 });
  assert.ok(await browserPage.locator('.library-tools').evaluate(bar => bar.scrollWidth <= bar.clientWidth));
  await page.screenshot({ path: shots + '/library-references-phone.png', animations: 'disabled' });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ colorScheme: 'light' });
  await filters.click();
  assert.equal(await option('Bibliography').getAttribute('aria-checked'), 'true');
  await option('All').click();
  await check.waitFor();
  const panel = page.locator('.library-panel');
  const more = () => page.getByRole('button', { name: 'More library actions', exact: true }).click();
  const verdicts = () => page.locator('.library-claim-head > :first-child').allTextContents();
  // Citing locations are readable before selecting anything. References
  // shows only this paper, including when another paper uses a different key.
  await knuth.getByRole('button', { name: /Open PDF, Fixture paper, 1 Introduction, p\. 2/ }).waitFor();
  assert.deepEqual(await knuth.locator('.work-position').allTextContents(), ['p. 2', 'p. 4']);
  assert.equal(await knuth.locator('.work-document').count(), 0);
  assert.equal(await knuth.locator('.work-section').innerText(), '§1');
  assert.ok(await knuth.evaluate(row => {
    const links = row.querySelector('.work-links').getBoundingClientRect();
    const byline = row.querySelector('.library-byline').getBoundingClientRect();
    const tag = getComputedStyle(row.querySelector('.work-location'));
    return links.x >= byline.right && Math.abs(links.y - byline.y) <= 2 && row.offsetHeight === 52 &&
      tag.backgroundColor !== 'rgba(0, 0, 0, 0)' && parseFloat(tag.borderRadius) >= links.height / 2;
  }));
  assert.equal(await wadler.locator('.work-position').textContent(), 'results.tex:123');
  assert.match(await wadler.locator('.work-location').getAttribute('title'), /chapters\/experimental-methodology\/results\.tex:123/);
  // No separate checks list or implicit model/PDF lookup on selection.
  await wadler.click();
  await panel.locator('.library-claims').getByText('wadler', { exact: true }).first().waitFor();
  assert.equal(await panel.locator('.library-claim').count(), 1);
  await panel.locator('.library-claim').getByRole('button', { name: /main\.tex:3/ }).waitFor();
  assert.equal(await page.locator('.library-browser .works-window').count(), 1);
  assert.deepEqual(checks, []);
  assert.deepEqual(finds, [], 'opening the library does not trigger online PDF lookup');
  await more();
  await page.getByRole('menuitem', { name: 'Find PDFs', exact: true }).click();
  await panel.getByText('Not open access', { exact: true }).first().waitFor();
  assert.deepEqual(finds, [{ online: true }]);
  // A lookup finishing in the background must refresh the rows without a window focus event.
  waitingForPdf = true;
  report.library.pending = 1;
  const pending = page.waitForResponse(r => new URL(r.url()).pathname === '/api/projects/paper/library');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await pending;
  const refreshed = browserPage.getByRole('row', { name: /Notes on typography/ });
  await refreshed.waitFor();
  assert.equal(await refreshed.locator('.work-pdf svg').count(), 0);
  await refreshed.locator('.work-pdf svg').waitFor();
  // A single work also has a direct Find PDF action.
  await panel.getByRole('button', { name: 'Find PDF for wadler', exact: true }).click();
  assert.deepEqual(finds.at(-1), { online: true, entry: 'refs.bib#wadler', retry: true });
  await page.screenshot({ path: shots + '/library-missing.png', animations: 'disabled' });

  await filters.click();
  await option('1 without a PDF').click();
  await knuth.waitFor({ state: 'detached' });
  await wadler.click();
  assert.equal(await browserPage.getByRole('row').count(), 1);
  await filters.click();
  await option('All').click();
  await wadler.click();

  // A work's Add PDF gives the chosen file to that work.
  const chooser = page.waitForEvent('filechooser');
  await panel.getByRole('button', { name: 'Add a PDF for wadler', exact: true }).click();
  await (await chooser).setFiles({ name: 'wadler.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 wadler') });
  await panel.getByRole('button', { name: 'Open PDF', exact: true }).waitFor();
  await wadler.locator('.work-pdf svg').waitFor();
  assert.deepEqual(uploads, [{ target: 'refs.bib#wadler', name: 'wadler.pdf', bytes: 15 }]);

  // Batch PDF matching reports unmatched files, and dropping on the row targets the entry.
  await more();
  const batchPicker = page.waitForEvent('filechooser');
  await page.getByRole('menuitem', { name: 'Add PDFs…' }).click();
  await (await batchPicker).setFiles({ name: 'notes.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 notes') });
  await panel.getByText('notes.pdf matches no entry. Drop it on its entry.', { exact: true }).waitFor();
  assert.deepEqual(uploads.at(-1), { target: null, name: 'notes.pdf', bytes: 14 });
  const files = await page.evaluateHandle(() => { const data = new DataTransfer(); data.items.add(new File(['%PDF-1.4 notes'], 'notes.pdf', { type: 'application/pdf' })); return data; });
  await wadler.dispatchEvent('dragover', { dataTransfer: files });
  assert.equal(await wadler.evaluate(row => row.hasAttribute('data-over')), false, 'a normal drop cannot overwrite an existing attachment');
  await wadler.dispatchEvent('dragleave', { dataTransfer: files });
  await page.getByRole('button', { name: 'More work actions' }).click();
  await page.getByRole('menuitem', { name: 'Not this work', exact: true }).click();
  await wadler.locator('.work-pdf svg').waitFor({ state: 'detached' });
  await wadler.dispatchEvent('dragover', { dataTransfer: files });
  assert.ok(await wadler.evaluate(row => row.hasAttribute('data-over')));
  await wadler.dispatchEvent('drop', { dataTransfer: files });
  await panel.getByText(/matches no entry/).waitFor({ state: 'detached' });
  assert.deepEqual(uploads.at(-1), { target: 'refs.bib#wadler', name: 'notes.pdf', bytes: 14 });
  report.missing = [{ key: 'lost', file: 'main.tex', line: 17 }];
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await panel.locator('.reference-issues summary').click();
  const missing = panel.locator('.reference-issue').filter({ hasText: 'No entry has this key.' });
  await missing.getByRole('button', { name: /Open source editor.*main\.tex:17/ }).waitFor();
  assert.equal(await panel.getByRole('checkbox', { name: /lost/ }).isChecked(), true);
  report.missing = [];
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await panel.locator('.reference-issues').waitFor({ state: 'detached' });

  // A selected work: its names as they read, and the sentences citing it,
  // each one row with its verdict, what needs a look first.
  await knuth.click();
  const work = page.locator('.library-work');
  await work.getByRole('heading', { name: 'The TeXbook', exact: true }).waitFor();
  await work.getByText('Donald E. Knuth, András Kovács', { exact: true }).waitFor();
  const claims = work.locator('.library-claim');
  assert.equal(await claims.count(), 2);
  assert.deepEqual(await verdicts(), ['Not checked', 'Supported']);
  assert.equal(await claims.nth(0).locator('mark').textContent(), 'knuth');
  await claims.nth(0).getByRole('button', { name: /1 Introduction.*main\.tex:4/ }).waitFor();
  await claims.nth(1).getByRole('button', { name: /1 Introduction.*main\.tex:3/ }).waitFor();
  assert.equal(await claims.locator('summary button').count(), 0);
  await work.locator('.library-cover canvas').waitFor();
  await work.getByText('Typesetting').waitFor();
  await page.screenshot({ path: shots + '/library-work.png', animations: 'disabled' });
  // A replacement PDF moves a highlight while the same Cited detail stays open.
  const highlight = work.getByRole('button', { name: /Optimal line breaks/ });
  for (const [replacement, number] of [[added, 2], [hash, 1]]) {
    Object.assign(report.library.entries['refs.bib#knuth'].pdf, { hash: replacement, pages: number });
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await highlight.filter({ hasText: 'p. ' + number }).waitFor({ timeout: 5000 });
    assert.equal(await highlight.isEnabled(), true);
    if (number === 2) {
      await work.locator('.library-cover canvas').waitFor();
      await highlight.scrollIntoViewIfNeeded();
      await page.screenshot({ path: shots + '/library-relocated.png', animations: 'disabled' });
    }
  }
  async function roundTrip(title) {
    await page.getByRole('button', { name: 'Open Library', exact: true }).click();
    await page.locator('.library-browser').getByRole('searchbox', { name: 'Search works' }).waitFor();
    await work.getByRole('heading', { name: title, exact: true }).waitFor();
    await work.locator('.item-list').getByRole('button', { name: /^Fixture paper/ }).click();
    await filters.getByText('3 works', { exact: true }).waitFor();
    assert.equal(await browserPage.getByRole('row').count(), 3);
    await work.getByRole('heading', { name: title, exact: true }).waitFor();
  }
  await roundTrip('The TeXbook');
  await filters.press('ArrowDown');
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await filters.getByText('Collected 1 work').waitFor();
  await browserPage.getByRole('row', { name: /Notes on typography/ }).click();
  await page.getByRole('heading', { name: 'Notes on typography' }).waitFor();
  await work.getByText('Typesetting', { exact: true }).waitFor();
  assert.equal(await work.locator('.library-claims').count(), 0);
  await page.screenshot({ path: shots + '/library-collected.png', animations: 'disabled' });
  const readCollected = page.getByRole('button', { name: 'Open PDF', exact: true });
  await readCollected.click();
  await page.getByRole('button', { name: 'Back to References' }).click();
  await page.waitForFunction(() => document.activeElement?.textContent.includes('Open PDF'));
  await roundTrip('Notes on typography');
  await filters.click();
  await option('Collected').click();
  await browserPage.getByRole('row', { name: /Notes on typography/ }).click();
  // A Library destination must not become an invisible filter when switching back to Papers.
  for (const destination of ['Open Library', 'Books']) {
    await browserPage.getByRole('button', { name: destination, exact: true }).click();
    await page.locator('.library-nav').waitFor();
    if (destination === 'Books') await page.getByRole('treeitem', { name: 'Books', selected: true }).waitFor();
    const returning = page.waitForRequest(r => new URL(r.url()).pathname === '/api/library/works' && new URL(r.url()).searchParams.get('projectId') === 'paper');
    await page.locator('.sidebar .papers-link').click();
    assert.equal(new URL((await returning).url()).searchParams.has('collectionId'), false);
    await filters.getByText('Collected 1 work').waitFor();
    await work.getByRole('heading', { name: 'Notes on typography', exact: true }).waitFor();
  }
  await filters.press('ArrowDown');
  await page.keyboard.press('Home');
  await page.keyboard.press('Enter');
  await filters.getByText('3 works', { exact: true }).waitFor();
  await knuth.click();
  await work.getByRole('heading', { name: 'The TeXbook' }).waitFor();

  // A supported citation stays one row until opened; its quote opens the PDF at its lines, and Back returns to it.
  const supportedRow = claims.nth(1);
  assert.equal(await supportedRow.locator('details').getAttribute('open'), null);
  await supportedRow.locator('summary').click();
  const quote = supportedRow.getByRole('button', { name: /TeX breaks paragraphs into lines with a total-fit algorithm/ });
  await quote.click();
  const back = page.getByRole('button', { name: 'Back to References', exact: true });
  await back.waitFor();
  await page.locator('.library-reader .source-mark').first().waitFor();
  assert.ok(await back.evaluate(button => button === document.activeElement), 'The reader focuses its Back button');
  await page.screenshot({ path: shots + '/library-evidence.png', animations: 'disabled' });
  // When another window removes the paper, its PDF stays but no longer leads to a sentence in it.
  await page.locator('.library-reader').getByRole('button', { name: /^Relied on by/ }).first().click();
  const showSentence = page.getByRole('button', { name: 'Show in document', exact: true });
  await showSentence.waitFor();
  const papers = state.projects;
  state.projects = [{ ...papers[0], id: 'other', name: 'Other paper' }];
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await showSentence.waitFor({ state: 'detached' });
  state.projects = papers;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await showSentence.waitFor();
  await page.keyboard.press('Escape');
  await back.click();
  await quote.waitFor();
  assert.ok(await quote.evaluate(button => button === document.activeElement), 'Back returns focus to the quote');

  // One record can have several keys in this paper. Show all of them in
  // the inspector and make the scope of reader tasks explicit.
  const alternate = entry('texbook', 'The TeXbook', 'Donald E. Knuth');
  // A named \nocite has a location without a checkable sentence.
  alternate.cited.push({ file: 'appendix/sources.tex', line: 82, section: 'Supplement' });
  report.entries.push(alternate);
  report.library.entries[alternate.id] = report.library.entries['refs.bib#knuth'];
  report.citations.push({ ...report.citations[0], id: 'alternate', keys: ['texbook'], sentence: 'See [texbook].', findings: {} });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await panel.locator('.library-claims').getByText('texbook', { exact: true }).first().waitFor();
  assert.equal(await panel.locator('.library-claims').count(), 2);
  await panel.getByRole('button', { name: /Supplement.*appendix\/sources\.tex:82/ }).waitFor();
  await panel.getByRole('button', { name: 'Open PDF', exact: true }).click();
  const reader = page.locator('.library-reader');
  await reader.locator('.reading-toggle').waitFor();
  if (!await reader.getByRole('tab', { name: 'Info' }).isVisible()) await reader.locator('.reading-toggle').click();
  await reader.getByRole('tab', { name: 'Info' }).click();
  await reader.getByRole('button', { name: 'More work actions' }).click();
  for (const key of ['knuth', 'texbook']) await reader.getByRole('menuitem', { name: `Check citations (${key})` }).waitFor();
  await page.keyboard.press('Escape');
  report.entries.pop(); report.citations.pop(); delete report.library.entries[alternate.id];
  await back.click();
  await panel.locator('.library-claims').getByText('texbook', { exact: true }).first().waitFor({ state: 'detached' });

  // The search also finds words in the works' PDFs, as passages with their
  // page; a passage opens its PDF there.
  await page.getByRole('button', { name: 'Search in', exact: true }).click();
  await page.getByRole('menuitemradio', { name: 'Everything', exact: true }).click();
  await page.getByRole('searchbox', { name: 'Search works' }).fill('total-fit');
  const snippet = page.locator('.passage-results .library-row');
  await snippet.getByText('PDF p. 1', { exact: true }).waitFor();
  assert.deepEqual(await snippet.locator('mark').allTextContents(), ['total', 'fit']);
  assert.equal(searches.at(-1), 'total-fit');
  await page.screenshot({ path: shots + '/library-search-pdfs.png', animations: 'disabled' });
  await more();
  const inSearch = page.waitForEvent('filechooser');
  await page.getByRole('menuitem', { name: 'Add PDFs…' }).click();
  await (await inSearch).setFiles([]);
  await snippet.click();
  await page.locator('.library-reader .source-mark').first().waitFor();
  await page.getByRole('button', { name: 'Back to References', exact: true }).click();
  await page.getByRole('searchbox', { name: 'Search works' }).fill('');
  await page.locator('.passage-results').waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Search in', exact: true }).click();
  await page.getByRole('menuitemradio', { name: 'All Fields & Tags' }).click();
  assert.deepEqual(checks, [], 'viewing references and evidence does not launch a check');

  // Check starts a check task at once, with the quick model, and opens its page.
  await check.click();
  const view = page.locator('.citation-check-view');
  await view.getByRole('heading', { name: 'Check citations', exact: true }).waitFor();
  assert.equal(checks.length, 1);
  assert.deepEqual([checks.at(-1).projectId, checks.at(-1).agent, checks.at(-1).model], ['paper', 'deepseek', 'deepseek/deepseek-v4.1-flash-ultrafast']);
  await view.getByText('1 to look at', { exact: true }).waitFor();
  await view.locator('.citation-check-group li').first().getByText('The book breaks lines optimally but says nothing of linear values.', { exact: true }).waitFor();
  const show = view.getByRole('switch', { name: 'Show in the paper' });
  assert.equal(await show.isChecked(), false, 'the paper shows a check only when asked');
  await show.click();
  await page.waitForFunction(() => document.querySelector('.citation-check-show input')?.checked === true);
  assert.deepEqual(shows, [true]);
  await page.screenshot({ path: shots + '/library-check-task.png', animations: 'disabled' });
  // The author's own evidence cannot be dismissed or replaced by a rerun.
  const savedCitations = report.citations;
  report.uncited = 0;
  report.citations = [{ ...savedCitations[0], findings: { knuth: { ...supported, author: true, verdict: 'partial' } } }];
  await page.evaluate(() => window.dispatchEvent(new Event('papilot:evidence')));
  await view.getByText('Your evidence', { exact: true }).waitFor();
  assert.equal(await view.getByRole('button', { name: 'Dismiss' }).count(), 0);
  assert.equal(await view.getByRole('button', { name: 'Remove evidence' }).count(), 1);
  assert.equal(await view.getByRole('button', { name: 'Check again' }).isDisabled(), true);
  report.citations[0].findings.knuth.stale = true;
  await page.evaluate(() => window.dispatchEvent(new Event('papilot:evidence')));
  await view.getByRole('button', { name: 'Choose new evidence' }).waitFor({ timeout: 2500 });
  assert.equal(await view.getByRole('button', { name: 'Check again' }).isDisabled(), true);
  assert.equal(await view.getByRole('button', { name: 'Remove evidence' }).count(), 1);
  await page.screenshot({ path: shots + '/library-check-stale.png', animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 840 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await page.screenshot({ path: shots + '/library-check-stale-phone.png', animations: 'disabled' });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ colorScheme: 'light' });
  report.citations = [];
  await page.evaluate(() => window.dispatchEvent(new Event('papilot:evidence')));
  await view.getByRole('button', { name: 'Remove evidence' }).waitFor({ state: 'detached' });
  assert.equal(await view.getByRole('button', { name: 'Check again' }).isDisabled(), true);
  report.citations = savedCitations;
  report.uncited = 1;
  delete report.citations[1].findings.knuth;
  state.tasks = [];
  await openReferences();
  await knuth.waitFor();
  // The Library's menu holds only what manages PDFs; checking is the one button.
  await more();
  assert.deepEqual(await page.locator('.action-menu:popover-open [role^="menuitem"]').allTextContents(), ['Add PDFs…']);
  await page.keyboard.press('Escape');
  await knuth.click();

  // The author dismisses a finding they judge otherwise.
  const held = claims.filter({ hasText: 'TeX breaks paragraphs into lines optimally' });
  if (await held.locator('details').getAttribute('open') === null) await held.locator('summary').click();
  await held.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await page.waitForFunction(() => [...document.querySelectorAll('.library-claim-head > :first-child')].every(item => item.textContent === 'Not checked'));
  assert.deepEqual(forgotten, [['s1', 'knuth']]);

  // The search finds works by author.
  const search = page.getByRole('searchbox', { name: 'Search works' });
  await search.fill('wadler');
  await knuth.waitFor({ state: 'detached' });
  assert.match(await wadler.locator('.library-byline').innerText(), /Wadler/);
  await search.fill('');

  // Not this work, in the work's menu, takes the PDF away; the work needs the author again.
  await knuth.waitFor();
  await wadler.click();
  await page.getByRole('button', { name: 'More work actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Not this work', exact: true }).click();
  await panel.getByRole('button', { name: 'Add a PDF for wadler', exact: true }).waitFor();
  await wadler.locator('.work-pdf svg').waitFor({ state: 'detached' });
  assert.deepEqual(removals, ['refs.bib#wadler', 'refs.bib#wadler']);
  const target = panel.getByRole('button', { name: 'Add a PDF for wadler', exact: true });
  const attached = page.waitForResponse(r => new URL(r.url()).pathname === '/api/projects/paper/library/pdf');
  await target.dispatchEvent('drop', { dataTransfer: files });
  await attached;
  assert.deepEqual(uploads.at(-1), { target: 'refs.bib#wadler', name: 'notes.pdf', bytes: 14 });
  await wadler.locator('.work-pdf svg').waitFor();
  await page.getByRole('button', { name: 'More work actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Not this work', exact: true }).click();
  await target.waitFor();

  // In a narrow window the list and the selected work take turns, with a way back.
  await page.setViewportSize({ width: 700, height: 800 });
  assert.equal(await page.locator('.library-detail-pane').isVisible(), false);
  await page.getByRole('button', { name: /The TeXbook/ }).click();
  await work.getByRole('heading', { name: 'The TeXbook', exact: true }).waitFor();
  assert.equal(await page.locator('.library-list-pane').isVisible(), false);
  await page.screenshot({ path: shots + '/library-narrow-work.png', animations: 'disabled' });
  await page.getByRole('button', { name: 'Back to References', exact: true }).click();
  const row = page.getByRole('button', { name: /The TeXbook/ });
  await row.waitFor();
  assert.ok(await row.evaluate(button => button === document.activeElement), 'Back to the list returns focus to the work');
  await page.setViewportSize({ width: 1280, height: 800 });

  // Settings -> Library holds both OpenAlex and Zotero as modern integration cards.
  await page.locator('.settings-link').click();
  await page.locator('[data-settings-page="library"]').click();
  await page.locator('.settings-content-library .library-metrics').first().waitFor();
  await page.screenshot({ path: shots + '/library-zotero-settings.png', animations: 'disabled' });
  assert.equal(await page.getByText('Import from Zotero', { exact: true }).count(), 0, 'old servers have no import controls');
  // Clicking Add key opens the inline OpenAlex drawer with aria-expanded=true; canceling clears typed input; refused keys keep focus and valid keys show the budget bar without exposing the key.
  const addKeyButton = page.getByRole('button', { name: 'Add key', exact: true });
  assert.equal(await addKeyButton.getAttribute('aria-expanded'), 'false');
  await addKeyButton.click();
  const oaField = page.getByLabel('OpenAlex API key', { exact: true });
  await oaField.waitFor();
  await oaField.fill('TEMP_SECRET');
  const oaCard = page.locator('.settings-content-library .library-source-card', { has: page.getByRole('heading', { name: 'OpenAlex' }) });
  const oaCancel = oaCard.getByRole('button', { name: 'Cancel', exact: true });
  assert.equal(await oaCancel.getAttribute('aria-expanded'), 'true');
  await oaCancel.click();
  await page.getByRole('button', { name: 'Add key', exact: true }).click();
  assert.equal(await oaField.inputValue(), '', 'canceling clears unsaved API key input');
  await page.getByRole('button', { name: 'Save key', exact: true }).click();
  await page.getByText('Paste the API key you created on openalex.org.', { exact: true }).first().waitFor();
  assert.equal(await oaField.getAttribute('aria-invalid'), 'true');
  await oaField.fill('WRONG_OA');
  await page.getByRole('button', { name: 'Save key', exact: true }).click();
  await page.getByText('OpenAlex does not accept this key. Check it and try again.', { exact: true }).waitFor();
  assert.ok(await oaField.evaluate(input => input === document.activeElement), 'A refused OpenAlex key keeps focus in its field');
  await oaField.fill('OPENALEXKEY123');
  await oaField.press('Enter');
  await oaCard.getByText('$0.75 of $1.00 left', { exact: true }).waitFor();
  await oaCard.locator('progress.library-budget-bar').waitFor();
  assert.deepEqual(openalexKeys, ['WRONG_OA', 'OPENALEXKEY123']);
  assert.ok(!(await page.locator('.settings-content-library').innerText()).includes('OPENALEXKEY123'));
  await page.screenshot({ path: shots + '/library-openalex-settings.png', animations: 'disabled' });
  await page.getByRole('button', { name: 'Remove key', exact: true }).click();
  await page.getByRole('button', { name: 'Add key', exact: true }).waitFor();
  const localRow = page.locator('.settings-content-library .library-subrow-wrap', { has: page.getByRole('heading', { name: 'Zotero on this computer' }) });
  await localRow.getByText('/Users/researcher/Zotero', { exact: true }).waitFor();
  assert.equal(await localRow.locator('.library-metrics div', { hasText: 'Items with a PDF' }).locator('dd').textContent(), '873');
  // Another data directory can be chosen: one without Zotero's database is
  // refused, and the choice can be undone.
  await page.getByRole('button', { name: 'Change…', exact: true }).click();
  const place = page.getByRole('textbox', { name: 'Zotero data directory', exact: true });
  assert.equal(await place.inputValue(), '/Users/researcher/Zotero');
  await place.fill('/Volumes/Archive/Papers');
  await page.getByRole('button', { name: 'Use', exact: true }).click();
  await page.getByText('This folder has no zotero.sqlite. Choose Zotero\'s data directory, the folder with zotero.sqlite and storage.', { exact: true }).waitFor();
  await place.fill('/Volumes/Archive/Zotero');
  await place.press('Enter');
  await localRow.getByText('/Volumes/Archive/Zotero', { exact: true }).waitFor();
  await localRow.getByText('Chosen by you', { exact: true }).waitFor();
  await page.screenshot({ path: shots + '/library-zotero-chosen.png', animations: 'disabled' });
  await page.getByRole('button', { name: 'Use the detected location', exact: true }).click();
  await localRow.getByText('/Users/researcher/Zotero', { exact: true }).waitFor();
  assert.deepEqual(located, ['/Volumes/Archive/Papers', '/Volumes/Archive/Zotero', null]);
  // Opening the Zotero account drawer: a refused key keeps focus; a valid key
  // shows the account's libraries and metrics without ever displaying the key.
  const accountRow = page.locator('.settings-content-library .library-subrow-wrap', { has: page.getByRole('heading', { name: 'Zotero account' }) });
  await accountRow.getByRole('button', { name: 'Connect account', exact: true }).click();
  const field = page.getByLabel('Zotero API key', { exact: true });
  await field.waitFor();
  await field.fill('WRONGKEY');
  await accountRow.locator('form').getByRole('button', { name: 'Connect account', exact: true }).click();
  await page.getByText('Zotero does not accept this key. Check it and try again.', { exact: true }).waitFor();
  assert.equal(await field.getAttribute('aria-invalid'), 'true');
  assert.ok(await field.evaluate(input => input === document.activeElement), 'A refused key keeps focus in its field');
  await page.screenshot({ path: shots + '/library-zotero-key-refused.png', animations: 'disabled' });
  await field.fill('GOODKEY123');
  await field.press('Enter');
  await accountRow.getByText('researcher', { exact: true }).waitFor();
  await accountRow.getByText('My Library and Lab').waitFor();
  assert.equal(await accountRow.locator('.library-metrics div', { hasText: 'Items with a PDF' }).locator('dd').textContent(), '319');
  assert.deepEqual(keys, ['WRONGKEY', 'GOODKEY123']);
  assert.ok(!(await page.locator('.settings-content-library').innerText()).includes('GOODKEY123'));
  await page.screenshot({ path: shots + '/library-zotero-account.png', animations: 'disabled' });
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await accountRow.getByRole('button', { name: 'Connect account', exact: true }).click();
  await field.waitFor();
  // An empty key is asked for at its field.
  await accountRow.locator('form').getByRole('button', { name: 'Connect account', exact: true }).click();
  await page.getByText('Paste the API key you created on zotero.org.', { exact: true }).first().waitFor();
  assert.equal(await field.getAttribute('aria-invalid'), 'true');
  assert.deepEqual(keys, ['WRONGKEY', 'GOODKEY123']);
  await page.getByRole('switch', { name: 'Use PDFs from Zotero', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('#settings-zotero').checked && !document.querySelector('#settings-zotero').disabled);
  assert.deepEqual(switched, [false]);
  // The library leaves Zotero to the server's setting.
  assert.ok(looks.length && looks.every(query => !query.includes('zotero')), looks.join(' '));
  await page.getByRole('button', { name: 'Close', exact: true }).click();

  // The works without a PDF go to an agent as a task draft the author can edit.
  await page.getByRole('button', { name: 'More library actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Ask an agent to find 1 PDF…', exact: true }).click();
  await page.waitForFunction(() => (localStorage.getItem('papilot:new-task') || '').includes('library_add'));
  const draft = await page.evaluate(() => localStorage.getItem('papilot:new-task'));
  assert.match(draft, /^- wadler: Linear types can change the world! \(Philip Wadler, 1990\) https:\/\/doi\.org\/10\.1000\/open$/m);
  assert.match(draft, /never shadow libraries/);

  // Automatic citation checks use a read-only agent when the editing default is ZCode.
  quickModel = null;
  state.runtimes = {
    codex: { ...state.runtime, authenticated: true },
    zcode: { ...state.runtime, authenticated: true, authenticationUnchecked: true, supportsReadOnlyTasks: false },
  };
  await page.evaluate(() => localStorage.setItem('papilot:agent', 'zcode'));
  await page.reload();
  await openReferences();
  await check.click();
  await view.getByRole('heading', { name: 'Check citations', exact: true }).waitFor();
  assert.deepEqual([checks.at(-1).projectId, checks.at(-1).agent, checks.at(-1).model], ['paper', 'codex', null]);

  // An author-disabled runtime cannot be used as a fallback.
  state.runtimes.codex = { ...state.runtimes.codex, hidden: true };
  await page.reload();
  await openReferences();
  const checksBefore = checks.length;
  await check.click();
  await page.getByRole('alert').getByText('Connect an agent that supports read-only tasks, such as Codex.', { exact: true }).waitFor();
  assert.equal(checks.length, checksBefore);
  // Explicit quick models stay pinned when an alternate provider is ready.
  await page.getByRole('button', { name: 'Dismiss error' }).click();
  quickModel = { agent: 'codex', model: null, effort: null };
  state.runtimes.deepseek = { ...state.runtime, authenticated: true };
  await page.reload();
  await openReferences();
  await check.click();
  await page.getByRole('alert').getByText('Connect an agent that supports read-only tasks, such as Codex.', { exact: true }).waitFor();
  assert.equal(checks.length, checksBefore);

  // A stored editing-only Quick model also stays pinned until the author changes it.
  quickModel = { agent: 'qoder', model: 'qoder-model', effort: null };
  state.runtimes.qoder = { ...state.runtime, authenticated: true, supportsReadOnlyTasks: false };
  await page.reload();
  await openReferences();
  await check.click();
  await page.getByRole('alert').getByText('The selected agent does not support read-only tasks. Select another agent.', { exact: true }).waitFor();
  assert.equal(checks.length, checksBefore);
  // Switching papers while a library mutation is in flight must not leak
  // the previous paper's error or report into the newly selected paper.
  state.projects = [
    { id: 'paper', name: 'Fixture paper', path: '/papers/fixture', createdAt: 1 },
    { id: 'paper-b', name: 'Second paper', path: '/papers/second', createdAt: 2 },
  ];
  for (const shouldFail of [true, false]) {
    report.citations[0].findings.knuth = supported;
    forgetShouldFail = shouldFail;
    await page.evaluate(() => localStorage.setItem('papilot:project', 'paper'));
    await page.reload();
    await openReferences();
    await knuth.click();
    const staleClaim = claims.filter({ hasText: 'TeX breaks paragraphs into lines optimally' });
    if (await staleClaim.locator('details').getAttribute('open') === null) await staleClaim.locator('summary').click();
    forgetGate = new Promise(resolve => { releaseForget = resolve; });
    const forgetReq = page.waitForRequest(req => new URL(req.url()).pathname === '/api/projects/paper/citations/forget');
    const forgetRes = page.waitForResponse(res => new URL(res.url()).pathname === '/api/projects/paper/citations/forget');
    await staleClaim.getByRole('button', { name: 'Dismiss', exact: true }).click();
    await forgetReq;
    await page.getByRole('button', { name: 'Document: Fixture paper' }).click();
    await page.getByRole('menuitemradio', { name: 'Second paper', exact: true }).click();
    await openReferences();
    await rowFor(/LaTeX: A Document Preparation System/).waitFor();
    assert.equal(await check.count(), 0);
    forgetGate = null;
    releaseForget();
    await (await forgetRes).finished();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await rowFor(/LaTeX: A Document Preparation System/).waitFor();
    assert.equal(await check.count(), 0);
    assert.equal(await panel.getByRole('alert').count(), 0, 'stale error from previous paper must not appear on second paper');
    assert.equal(await panel.locator('.inline-error').count(), 0, 'stale inline error must not appear on second paper');
  }
  // Citation-check completion and error reporting must stay scoped to the
  // navigation session that started the check (A -> B error leak, and A -> B -> A manuscript takeover).
  quickModel = { agent: 'deepseek', model: 'deepseek/deepseek-v4.1-flash-ultrafast', effort: null };
  state.runtimes.deepseek = { ...state.runtime, authenticated: true };
  // 1) Failed check started in paper A must not display its error toast on paper B.
  checkShouldFail = true;
  await page.evaluate(() => localStorage.setItem('papilot:project', 'paper'));
  await page.reload();
  await openReferences();
  await knuth.waitFor();
  checkGate = new Promise(resolve => { releaseCheck = resolve; });
  let checkReq = page.waitForRequest(req => new URL(req.url()).pathname === '/api/citation-checks');
  let checkRes = page.waitForResponse(res => new URL(res.url()).pathname === '/api/citation-checks');
  await check.click();
  await checkReq;
  assert.ok(await check.isDisabled(), 'a pending launch cannot create a second check');
  await page.getByRole('button', { name: 'Document: Fixture paper' }).click();
  await page.getByRole('menuitemradio', { name: 'Second paper', exact: true }).click();
  await openReferences();
  await rowFor(/LaTeX: A Document Preparation System/).waitFor();
  assert.equal(await check.count(), 0);
  checkGate = null;
  releaseCheck();
  await (await checkRes).finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await page.locator('.toast[role="alert"]').count(), 0, 'failed citation check from paper A must not show a toast on paper B');

  // 2) Delayed successful check started in paper A library must not hijack
  //    navigation after returning via A -> B -> A's manuscript.
  checkShouldFail = false;
  state.tasks = [];
  await page.evaluate(() => localStorage.setItem('papilot:project', 'paper'));
  await page.reload();
  await openReferences();
  await knuth.waitFor();
  checkGate = new Promise(resolve => { releaseCheck = resolve; });
  checkReq = page.waitForRequest(req => new URL(req.url()).pathname === '/api/citation-checks');
  checkRes = page.waitForResponse(res => new URL(res.url()).pathname === '/api/citation-checks');
  await check.click();
  await checkReq;
  assert.ok(await check.isDisabled(), 'a pending launch cannot create a second check');
  await page.getByRole('button', { name: 'Document: Fixture paper' }).click();
  await page.getByRole('menuitemradio', { name: 'Second paper', exact: true }).click();
  await page.getByRole('button', { name: 'Document: Second paper' }).click();
  await page.getByRole('menuitemradio', { name: 'Fixture paper', exact: true }).click();
  await page.locator('.sidebar .manuscript-link').click();
  await page.locator('.manuscript').waitFor();
  checkGate = null;
  releaseCheck();
  await (await checkRes).finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await page.locator('.citation-check-view').count(), 0, 'delayed citation check must not take over manuscript after A -> B -> A navigation');

  // A delayed "Keep on manuscript" from paper A after switching to paper B
  // must not increment manuscriptRequest and discard paper B's only load.
  state.tasks = [{ id: 'review-a', projectId: 'paper', name: 'review-a', title: 'Review paper A', titleSource: 'prompt', instructions: '', mode: 'review', status: 'reviewing', worktree: '', threadId: null, turnId: null, model: null, aiReview: { key: 'rev-key', notes: 1 }, createdAt: 8, updatedAt: 8, feedbackCursor: 0, error: null, review: { state: 'done', round: null, counts: {}, files: [], unsent: 0, comments: 0 } }];
  await page.evaluate(() => localStorage.setItem('papilot:project', 'paper'));
  await page.reload();
  await page.locator('#task-sidebar .task-link', { hasText: 'Review paper A' }).click();
  await page.getByRole('button', { name: 'AI suggestions', exact: true }).click();
  copyGate = new Promise(resolve => { releaseCopy = resolve; });
  const copyReq = page.waitForRequest(req => new URL(req.url()).pathname === '/api/tasks/review-a/ai-review/rev-note-1/copy');
  const copyRes = page.waitForResponse(res => new URL(res.url()).pathname === '/api/tasks/review-a/ai-review/rev-note-1/copy');
  await page.getByRole('dialog', { name: 'AI suggestion 1', exact: true }).getByRole('button', { name: 'Keep on manuscript', exact: true }).click();
  await copyReq;
  manuscriptBGate = new Promise(resolve => { releaseManuscriptB = resolve; });
  stalePaperManuscriptRequests = 0;
  const manuscriptBReq = page.waitForRequest(req => new URL(req.url()).pathname === '/api/projects/paper-b/manuscript');
  const manuscriptBRes = page.waitForResponse(res => new URL(res.url()).pathname === '/api/projects/paper-b/manuscript');
  await page.getByRole('button', { name: 'Document: Fixture paper' }).click();
  await page.getByRole('menuitemradio', { name: 'Second paper', exact: true }).click();
  await manuscriptBReq;
  // Release paper A's copy response while paper B's manuscript load is still in flight.
  copyGate = null;
  releaseCopy();
  await (await copyRes).finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(stalePaperManuscriptRequests, 0, 'stale onCopied for paper A must not issue a manuscript load after switching to paper B');
  manuscriptBGate = null;
  releaseManuscriptB();
  await (await manuscriptBRes).finished();
  await page.getByText('Second paper preview ready', { exact: true }).waitFor({ timeout: 2000 });

  // Checked citations and missing keys both open the manuscript, including
  // when switching files and when the manuscript PDF failed to build.
  report.citations[0].findings.knuth = supported;
  report.missing = [{ key: 'lost', file: 'chapters/appendix.tex', line: 17, section: 'Appendix' }];
  await page.evaluate(() => localStorage.setItem('papilot:project', 'paper'));
  await page.reload();
  await openReferences();
  await knuth.click();
  await claims.filter({ hasText: 'Supported' }).getByRole('button', { name: /main\.tex:3/ }).click();
  const flashed = page.locator('.source-panel .cm-source-flash');
  await flashed.filter({ hasText: 'TeX breaks paragraphs' }).waitFor();
  await openReferences();
  await panel.locator('.reference-issues summary').click();
  await missing.getByRole('button', { name: /chapters\/appendix\.tex:17/ }).click();
  await flashed.filter({ hasText: 'Missing' }).waitFor();
  report.missing = [];
  delete report.citations[0].findings.knuth;

  for (const language of ['zh-CN', 'de']) {
    await page.evaluate(value => {
      localStorage.setItem('papilot:project', 'paper');
      localStorage.setItem('papilot:language', value);
    }, language);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.reload();
    await page.locator('.sidebar .references-link').click();
    await browserPage.getByRole('row', { name: /The TeXbook/ }).click();
    await browserPage.locator('.library-item-pane .library-claim').first().waitFor();
    await page.screenshot({ path: shots + '/library-references-' + language + '.png', animations: 'disabled' });
    await filters.click();
    await page.screenshot({ path: shots + '/library-reference-menu-' + language + '.png', animations: 'disabled' });
    await page.keyboard.press('Escape');
    for (const width of [1280, 1070, 920, 390, 320]) {
      await page.setViewportSize({ width, height: 800 });
      assert.ok(await browserPage.locator('.library-tools').evaluate(bar => bar.scrollWidth <= bar.clientWidth), language + ' toolbar at ' + width);
    }
    await page.emulateMedia({ colorScheme: 'dark' });
    await browserPage.locator('.library-row').filter({ hasText: 'The TeXbook' }).click();
    await browserPage.locator('.library-claim .library-evidence').first().waitFor();
    assert.ok(await browserPage.locator('.library-item-pane').evaluate(pane => pane.scrollWidth <= pane.clientWidth));
    await browserPage.locator('.library-claim-where').filter({ hasText: 'main.tex:4' }).waitFor();
    await page.screenshot({ path: shots + '/library-citations-phone-' + language + '.png', animations: 'disabled' });
    await page.locator('.library-back').click();
    const list = browserPage.locator('.works-window');
    await list.locator('.work-position').first().waitFor();
    assert.ok(await list.locator('.library-item').evaluateAll(rows => rows.every(row => row.offsetHeight === 52 && row.scrollWidth <= row.clientWidth)));
    const source = list.locator('.work-location').filter({ hasText: 'results.tex:123' });
    assert.ok(await source.evaluate(el => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth));
    assert.equal(await list.locator('button button').count(), 0);
    await page.screenshot({ path: shots + '/library-locations-phone-' + language + '.png', animations: 'disabled' });
    // With little room beside a long citation key the +N menu must still
    // expose every page. It must not cover part of the first page number.
    longKey = true;
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.reload();
    await openReferences();
    await page.setViewportSize({ width: 320, height: 800 });
    const tags = list.locator('.library-item').filter({ hasText: 'The TeXbook' }).locator('.work-links');
    await tags.locator('.work-position').filter({ hasText: '12' }).waitFor({ state: 'attached' });
    await tags.locator('.work-more').waitFor();
    const visible = await tags.locator('.work-location:visible').count();
    if (visible) assert.ok(await tags.evaluate(strip =>
      strip.querySelector('.work-position').getBoundingClientRect().right <= strip.querySelector('.work-more').getBoundingClientRect().left));
    await tags.locator('.work-more').click();
    assert.equal(await page.getByRole('menuitem').count(), 3 - visible);
    assert.ok(await tags.locator('.menu-label').evaluateAll(labels => labels.every(label => label.scrollWidth <= label.clientWidth)));
    await page.screenshot({ path: shots + '/library-locations-more-' + language + '.png', animations: 'disabled' });
    await page.keyboard.press('Escape');
    longKey = false;
    await page.emulateMedia({ colorScheme: 'light' });
  }
  assert.deepEqual(errors, []);
} finally {
  releaseForget?.();
  releaseCheck?.();
  releaseCopy?.();
  releaseManuscriptB?.();
  await browser.close();
  await server.close();
}
