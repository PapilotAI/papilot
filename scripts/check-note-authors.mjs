import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { readyRequirements } from './required-tools-fixture.mjs';
import { chromium, expect } from './playwright.mjs';

// Notes by the owner, two share-link reviewers and an older PDF import: the
// owner's notes look as before, everyone else's carry initials and a name, and
// the notes list can show one person's notes.
fs.mkdirSync('test-results', { recursive: true });
const server = Fastify();
let browser;

// Ada signed in; her notes carry the verified address of her account.
const ada = { id: 'share:prt_ada', name: 'Ada Lovelace', kind: 'guest', email: 'ada@example.org' };
const grace = { id: 'share:prt_grace', name: 'Grace Hopper', kind: 'guest' };
const share = participantId => ({ shareId: 'shr_fixture', commentId: `cmt_${participantId}`, participantId, revision: 1 });
const note = (id, page, top, extra = {}) => ({ id, projectId: 'paper', key: 'pdf', page, rect: [0.14, top, 0.46, top + 0.02], rects: [[0.14, top, 0.46, top + 0.02]], quote: `Passage ${id}`, comment: `Comment ${id}.`, source: { file: 'main.tex', lines: [10 + page, 10 + page] }, createdAt: 100, ...extra });
const notes = [
  note('mine', 0, 0.2),
  note('ada', 0, 0.3, { author: ada, share: share('prt_ada'), comment: 'The claim in this sentence needs a citation.' }),
  note('mine-yellow', 0, 0.45, { group: 'yellow' }),
  note('ada-yellow', 0, 0.55, { group: 'yellow', author: ada, share: share('prt_ada2') }),
  note('grace', 1, 0.2, { author: grace, share: share('prt_grace'), comment: 'Shorten this paragraph.' }),
  // Imported before authors had a kind.
  note('imported', 1, 0.4, { author: { id: 'pdf-import', name: 'Reviewer 2' } }),
];

try {
  await server.register(staticFiles, { root: path.resolve('dist') });
  const origin = await server.listen({ host: '127.0.0.1', port: 0 });
  const pdf = fs.readFileSync('tests/fixtures/outline.pdf');
  const words = JSON.parse(fs.readFileSync('tests/fixtures/outline-words.json', 'utf8'));
  browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });

  async function mountRoutes(page, annotations) {
    const state = { version: 'test', csrf: 'fixture', projects: [{ id: 'paper', name: 'Paper', path: '/tmp/paper' }], tasks: [], requests: [], runtime: { connected: true, authenticated: true, models: [] } };
    const git = { branch: 'main', files: [] };
    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url()), json = value => route.fulfill({ json: value });
      if (url.pathname === '/api/state') return json(state);
      if (url.pathname === '/api/runtime/requirements') return json(readyRequirements);
      if (url.pathname === '/api/updates') return json({ currentVersion: 'test', latestVersion: null, phase: 'idle', checkedAt: 1, error: null, canUpdate: false });
      if (url.pathname === '/api/note-alternatives') return json({ noteAlternatives: true, noteAlternativeRange: 'few' });
      if (url.pathname === '/api/indirect-changes') return json({ indirectChanges: false });
      if (url.pathname === '/api/quick-notes') return json({ quickNotes: null });
      if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
      if (url.pathname.endsWith('/files')) return json({ document: 'main.tex', files: [] });
      if (url.pathname.endsWith('/skills')) return json({ skills: [] });
      if (url.pathname.endsWith('/shares/sync')) return json({ synced: 0, failed: 0, changes: 0, deferred: 0 });
      if (url.pathname.endsWith('/git')) return json(git);
      if (url.pathname.endsWith('/git/overview')) return json({ worktrees: [], commits: [], truncated: false });
      if (url.pathname.endsWith('/manuscript')) return json({ git, document: 'main.tex', build: { status: 'ready', key: 'pdf', document: 'main.tex', pages: [[612, 792], [612, 792]] }, annotations });
      if (url.pathname.endsWith('/manuscript.pdf')) return route.fulfill({ contentType: 'application/pdf', body: pdf });
      if (url.pathname.endsWith('/manuscript/evidence')) return json({ key: 'pdf', marks: [], running: false });
      if (url.pathname.endsWith('/manuscript/words')) return json(words[Number(url.searchParams.get('page'))]);
      throw Error(`Unexpected request ${url.pathname}`);
    });
  }

  async function open(variant, annotations) {
    const page = await browser.newPage({ locale: 'en-US', reducedMotion: 'reduce', viewport: variant.viewport, hasTouch: variant.mobile, isMobile: variant.mobile, colorScheme: variant.theme });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(theme => {
      localStorage.setItem('papilot:language', 'en');
      localStorage.setItem('papilot:theme', theme);
    }, variant.theme);
    await mountRoutes(page, annotations);
    await page.goto(origin);
    if (variant.mobile) await page.getByRole('group', { name: 'Manuscript view' }).getByRole('button', { name: 'PDF', exact: true }).click();
    await page.locator(`.note-layer .note-tag[data-note="${annotations[0].id}"]`).first().waitFor();
    return { page, errors };
  }

  const listed = library => library.evaluate(root => Array.from(root.querySelectorAll('li[data-note]'), item => item.getAttribute('data-note')));

  for (const variant of [
    { name: 'desktop-light', viewport: { width: 1440, height: 900 }, mobile: false, theme: 'light' },
    { name: 'desktop-dark', viewport: { width: 1440, height: 900 }, mobile: false, theme: 'dark' },
    { name: 'mobile-light', viewport: { width: 390, height: 844 }, mobile: true, theme: 'light' },
    { name: 'mobile-dark', viewport: { width: 390, height: 844 }, mobile: true, theme: 'dark' },
  ]) {
    const { page, errors } = await open(variant, notes);
    try {
      // PDF tags: the owner's are a bare number, a reviewer's lead with initials.
      const tag = id => page.locator(`.note-layer .note-tag[data-note="${id}"]`).first();
      await expect(tag('mine')).toHaveText('1');
      await expect(tag('mine').locator('.note-author-avatar')).toHaveCount(0);
      await expect(tag('mine')).not.toHaveAttribute('data-author');
      await expect(tag('ada')).toHaveText('AL2');
      await expect(tag('ada')).toHaveAttribute('aria-label', 'Note 2: The claim in this sentence needs a citation. (from Ada Lovelace)');
      await expect(tag('ada')).toHaveAttribute('title', 'Ada Lovelace\nThe claim in this sentence needs a citation.');
      const [owner, reviewer] = await Promise.all([tag('mine').boundingBox(), tag('ada').boundingBox()]);
      assert.ok(reviewer.width > owner.width + 10, 'the reviewer tag makes room for the initials');

      // The popover names the reviewer where an AI suggestion names its agent.
      await tag('ada').click();
      const card = page.locator('.pdf-note-card[role="dialog"]');
      await expect(card.locator('.note-author-chip')).toHaveText('ALAda Lovelace');
      // A signed-in reviewer carries a mark with the account's address, which hovering the chip shows too.
      await expect(card.getByRole('img', { name: 'Signed in as ada@example.org' })).toBeVisible();
      await expect(card.locator('.note-author-chip')).toHaveAttribute('title', 'Ada Lovelace · Signed in as ada@example.org');
      await page.screenshot({ path: `test-results/note-authors-popover-${variant.name}.png`, animations: 'disabled' });
      await page.keyboard.press('Escape');
      await expect(card).toHaveCount(0);
      await tag('mine').click();
      await expect(card).toBeVisible();
      await expect(card.locator('.note-author-chip')).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(card).toHaveCount(0);

      // Note cards: the owner's look as before; reviewers' carry their name.
      await page.getByRole('button', { name: /^My notes(?: · .+)?$/ }).click();
      const library = page.getByRole('complementary', { name: 'PDF note library' });
      await expect(library).toBeVisible();
      const item = id => library.locator(`li[data-note="${id}"]`);
      await expect(item('mine').locator('.note-author-chip')).toHaveCount(0);
      await expect(item('mine-yellow').locator('.note-author-chip')).toHaveCount(0);
      await expect(item('ada').locator('.note-head .note-author-chip')).toHaveText('ALAda Lovelace');
      await expect(item('ada-yellow').locator('.note-author-chip')).toHaveText('ALAda Lovelace');
      await expect(item('imported').locator('.note-author-chip')).toHaveText('R2Reviewer 2');
      // Only the signed-in reviewer has the mark: a guest's name is all there is to a guest.
      await expect(item('ada').getByRole('img', { name: 'Signed in as ada@example.org' })).toBeVisible();
      await expect(item('grace').locator('.note-author-chip')).toHaveAttribute('title', 'Grace Hopper');
      await expect(item('grace').getByRole('img')).toHaveCount(0);
      await expect(item('ada').locator('.note-where')).toHaveText('Page 1 · main.tex:10');

      // The author filter.
      const filter = library.getByRole('combobox', { name: 'Show notes by' });
      await expect(filter).toHaveText('All authors');
      await expect(filter).toBeInViewport();
      if (variant.mobile) assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), variant.viewport.width);
      await page.screenshot({ path: `test-results/note-authors-list-${variant.name}.png`, animations: 'disabled' });
      await filter.click();
      const options = page.getByRole('listbox', { name: 'Show notes by' }).getByRole('option');
      await expect(options).toHaveText(['All authors6 notes', 'You2 notes', 'Ada Lovelace2 notes', 'Grace Hopper1 note', 'Reviewer 21 note']);
      await page.screenshot({ path: `test-results/note-authors-filter-${variant.name}.png`, animations: 'disabled' });
      await options.filter({ hasText: 'Grace Hopper' }).click();
      await expect(filter).toHaveText('Grace Hopper');
      assert.deepEqual(await listed(library), ['grace']);
      await filter.click();
      await options.filter({ hasText: 'Ada Lovelace' }).click();
      assert.deepEqual((await listed(library)).sort(), ['ada', 'ada-yellow']);
      await filter.click();
      await options.filter({ hasText: 'You' }).click();
      assert.deepEqual((await listed(library)).sort(), ['mine', 'mine-yellow']);
      await filter.click();
      await options.filter({ hasText: 'All authors' }).click();
      assert.deepEqual((await listed(library)).sort(), notes.map(item => item.id).sort());
      // The PDF keeps every mark whatever the list shows.
      await expect(page.locator('.note-layer .note-tag')).toHaveCount(notes.length);
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  }

  // One author, whether the owner or a single reviewer: no filter.
  for (const annotations of [[note('mine', 0, 0.2), note('mine-2', 0, 0.3)], [note('ada', 0, 0.2, { author: ada }), note('ada-2', 0, 0.3, { author: ada })]]) {
    const { page, errors } = await open({ viewport: { width: 1440, height: 900 }, mobile: false, theme: 'light' }, annotations);
    try {
      await page.getByRole('button', { name: /^My notes(?: · .+)?$/ }).click();
      const library = page.getByRole('complementary', { name: 'PDF note library' });
      await expect(library.locator('li[data-note]')).toHaveCount(2);
      await expect(library.getByRole('combobox', { name: 'Show notes by' })).toHaveCount(0);
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  }
  console.log('PASS: reviewer notes show initials and names on PDF tags, popovers and cards; the owner\'s notes are unchanged; the author filter narrows the list and appears only with several authors.');
} finally {
  await browser?.close();
  await server.close();
}
