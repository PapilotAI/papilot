import assert from 'node:assert/strict';
import path from 'node:path';
import { PDFDocument, PDFName, PDFString } from 'pdf-lib';
import { expect } from './playwright.mjs';
import { readyRequirements } from './required-tools-fixture.mjs';

async function sample(count) {
  const doc = await PDFDocument.create();
  for (let index = 0; index < count; index++) {
    const page = doc.addPage([600, 800]);
    page.drawText('Coastal field observations', { x: 50, y: 722, size: 24 });
    page.drawText('Survey results, station ' + (index + 1), { x: 50, y: 670, size: 16 });
    for (let i = 0; i < 22; i++) page.drawText('The team recorded bird counts and tide levels every morning.', { x: 50, y: 610 - i * 20, size: 12 });
  }
  const outline = doc.context.obj({ Type: 'Outlines', Count: 1 }), parent = doc.context.register(outline);
  const entry = doc.context.register(doc.context.obj({ Title: PDFString.of('Final station'), Parent: parent,
    Dest: [doc.getPage(count - 1).ref, 'Fit'] }));
  outline.set(PDFName.of('First'), entry); outline.set(PDFName.of('Last'), entry);
  doc.catalog.set(PDFName.of('Outlines'), parent);
  return Buffer.from(await doc.save());
}

export async function checkLibraryTabs(browser, base, shots) {
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(12000);
  const state = { version: '0.18.0', csrf: 'fixture', tasks: [], requests: [], projects: [{ id: 'p', name: 'Survey', path: '/fixture', createdAt: 1 }],
    runtime: { connected: true, authenticated: false, account: null, error: null, models: [] } };
  const sources = { 30: await sample(30), 300: await sample(300) };
  const works = Array.from({ length: 10 }, (_, i) => ({
    id: String(i), title: 'Coastal field observations, volume ' + (i + 1), authors: ['Maya Chen'], year: 2026, venue: 'Ecology',
    type: i ? 'article' : 'misc', doi: null, arxiv: i ? null : '2601.00001', url: null, fields: {}, source: { kind: 'bibtex' }, createdAt: 1, updatedAt: 1,
    pdf: { hash: String(i).repeat(64), source: 'author', pages: i % 2 ? 300 : 30, text: 'ready' },
    tags: ['Survey'], collections: [], notes: 2, lastRead: null, trashedAt: null, citedBy: [], collectedFor: [],
  }));
  let gone = '', merged = '', detached = '';
  await page.addInitScript(() => {
    localStorage.setItem('papilot:setup-seen', '1');
    const platform = sessionStorage.getItem('desktop-platform');
    if (platform) window.papilotDesktop = { platform };
  });
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url()), pathname = url.pathname.slice(4);
    const json = (json, status = 200) => route.fulfill({ json, status });
    if (pathname === '/state') return json(state);
    if (pathname === '/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (pathname === '/runtime/requirements') return json(readyRequirements);
    if (pathname === '/updates') return json({ currentVersion: state.version, phase: 'idle' });
    if (pathname.endsWith('/skills')) return json({ skills: [] });
    if (pathname.endsWith('/manuscript')) return json({ git: null, annotations: [], build: { status: 'failed', error: 'Fixture' } });
    if (pathname === '/library/collections') return json({ collections: [] });
    if (pathname === '/library/tags') return json({ tags: [{ name: 'Survey', works: works.length }] });
    if (pathname === '/library/works') return json({ works, total: works.length, nextCursor: null, unavailable: [] });
    const [, , , id, action] = pathname.split('/');
    if (pathname.startsWith('/library/works/')) {
      if (id === gone) return json({ error: 'Gone' }, 404);
      const work = works[id];
      if (action === 'read') return json({});
      if (route.request().method() === 'PATCH') {
        assert.equal(url.searchParams.get('updatedAt'), String(work.updatedAt));
        Object.assign(work, route.request().postDataJSON());
        work.updatedAt++;
        return json(work);
      }
      if (action === 'pdfs') return route.fulfill({ contentType: 'application/pdf', body: sources[work.pdf.pages] });
      if (action === 'notes') return json({ notes: ['yellow', 'purple'].map((group, i) => ({
        workId: id, id: 'note' + i, group, kind: 'note', pdfHash: work.pdf.hash, page: i, rect: [.08, .1, .45, .12],
        quote: i ? 'Recorded bird counts' : 'Survey results', comment: i ? 'Check the date' : 'Discuss in Methods', createdAt: 1, updatedAt: 1,
      })) });
      return json(id === merged ? works[2] : id === detached ? { ...work, pdf: null } : work);
    }
    return json({});
  });
  const strip = page.locator('.library-tabs'), home = strip.getByRole('tab').first();
  const tab = i => strip.getByRole('tab', { name: works[i].title, exact: true });
  const reader = page.locator('.library-reader:visible'), number = reader.locator('.pdf-pager input');
  const row = index => page.locator('.works-window [data-index="' + index + '"]');
  const shot = name => page.screenshot({ path: path.join(shots, 'tabs-' + name + '.png'), animations: 'disabled' });
  const ready = () => reader.locator('.note-layer').first().waitFor();
  const button = name => page.getByRole('button', { name, exact: true });
  const menu = name => page.getByRole('menuitem', { name, exact: true });
  const side = name => reader.getByRole('tab', { name, exact: true });
  const profile = process.env.PAPILOT_READER_PROFILE;
  const session = profile && await page.context().newCDPSession(page);
  async function memory() {
    await session.send('HeapProfiler.collectGarbage');
    const { usedSize } = await session.send('Runtime.getHeapUsage');
    const pixels = await page.evaluate(() => [...document.querySelectorAll('canvas')].reduce((n, c) => n + c.width * c.height, 0));
    const mounted = await page.locator('.library-reader').count();
    console.log({ mounted, heapMiB: Math.round(usedSize / 1048576), canvasMiB: Math.round(4 * pixels / 1048576) });
  }
  try {
    await page.goto(base); await page.locator('.sidebar .library-link').click(); await row(0).waitFor();
    await expect(strip).toHaveCount(0);
    if (profile) await memory();
    for (let i = 0; i < works.length; i++) {
      if (i) await home.click();
      await row(i).dblclick(); await ready();
      await expect(tab(i)).toHaveAttribute('aria-selected', 'true');
      if (profile && [2, 9].includes(i)) await memory();
    }
    const lastClose = tab(9).locator('..').getByRole('button');
    await expect(lastClose).toBeInViewport({ ratio: 1 });
    if (profile) {
      for (const i of [8, 9, 8, 9, 8, 9, 8, 9, 8, 9, 0, 1]) {
        const time = await tab(i).evaluate(async button => {
          const start = performance.now(); button.click();
          do {
            await new Promise(requestAnimationFrame);
            if (performance.now() - start > 12000) throw Error('Reader did not paint');
          } while (!document.querySelector('.library-pdf-panel:not([hidden]) .note-layer'));
          await new Promise(requestAnimationFrame);
          return Math.round(performance.now() - start);
        });
        console.log(works[i].pdf.pages, 'pages, tab', i, time, 'ms');
      }
    }
    await tab(0).click(); await ready();
    // As in a paper, notes are to the right of the PDF. The work's details take their place only when asked for.
    await expect(side('Notes')).toHaveAttribute('aria-selected', 'true');
    await expect(reader.locator('.reading-row')).toHaveCount(2); await expect(button('Edit Type')).toHaveCount(0);
    const [pages, notes] = await Promise.all(['.pdf-container', '.reading-right'].map(part => reader.locator(part).boundingBox()));
    assert.ok(notes.x >= pages.x + pages.width - 1, JSON.stringify({ pages, notes }));
    await expect(page.locator('.sidebar').getByText('Recently Read')).toBeVisible();
    await side('Notes').press('ArrowLeft'); await expect(side('Info')).toBeFocused();
    await expect(button('Edit Type')).toHaveText('Preprint'); await expect(reader.locator('.reading-row,.work-notes')).toHaveCount(0);
    await expect(button('Open PDF')).toHaveCount(0);
    // A PDF tab keeps its own actions when the underlying list moves to a paper.
    await home.click();
    await page.getByRole('treeitem', { name: 'Survey', exact: true }).click();
    await tab(0).click(); await ready();
    await button('Add to a paper').click();
    await expect(menu('Collect for paper…')).toBeVisible();
    await menu('Add to bibliography…').click();
    await expect(button('Choose a paper…')).toBeVisible();
    await page.keyboard.press('Escape');
    await home.click();
    await page.getByRole('treeitem', { name: 'My Library', exact: true }).click();
    await tab(1).click(); await ready();
    await side('Thumbnails').click();
    const thumbs = page.locator('.reading-pages');
    await expect(thumbs.locator('button')).toHaveCount(300);
    await thumbs.locator('canvas').first().waitFor();
    assert.ok(await thumbs.locator('canvas').count() < 20);
    await thumbs.locator('button').nth(11).click(); await expect(number).toHaveValue('12');
    await expect(thumbs.locator('[aria-current]')).toHaveText('12');
    await shot('pages');
    await reader.getByRole('button', { name: 'Contents', exact: true }).click(); await shot('outline');
    await reader.locator('.pdf-contents-menu button').first().click();
    await expect(number).toHaveValue('300');
    await page.reload(); await ready();
    await expect(side('Notes')).toHaveAttribute('aria-selected', 'true');
    await expect(number).toHaveValue('300');
    await home.click(); await expect(page.locator('.works-window button')).toHaveCount(0);
    await row(1).dblclick(); await ready();
    await expect(strip.getByRole('tab')).toHaveCount(11);
    await expect(side('Notes')).toHaveAttribute('aria-selected', 'true'); await expect(number).toHaveValue('300');
    await page.locator('.reading-row').filter({ hasText: 'Survey results' }).click(); await expect(number).toHaveValue('1');
    await home.click(); await tab(1).click(); await ready(); await expect(number).toHaveValue('1');
    await button('Purple').click(); await expect(page.locator('.reading-row')).toHaveCount(1);
    await button('Purple').click();
    const search = page.getByRole('searchbox', { name: 'Search notes' });
    await search.fill('methods'); await expect(page.locator('.reading-row')).toContainText('Survey results');
    await search.fill('recorded'); await expect(page.locator('.reading-row')).toContainText('Check the date');
    await page.locator('.reading-row').click(); await expect(number).toHaveValue('2');
    await button('Zoom in').click(); const zoom = await reader.locator('.zoom-chip').innerText();
    await page.reload(); await ready();
    await expect(tab(1)).toHaveAttribute('aria-selected', 'true');
    await expect(number).toHaveValue('2'); await expect(reader.locator('.zoom-chip')).toHaveText(zoom);
    await page.locator('.sidebar .papers-link').click(); await page.locator('.sidebar .library-link').click();
    await expect(tab(1)).toHaveAttribute('aria-selected', 'true'); await ready(); await expect(number).toHaveValue('2');
    await tab(1).dragTo(tab(0)); await expect(strip.getByRole('tab').nth(1)).toHaveText(works[1].title);
    await tab(1).press('ArrowRight'); await expect(tab(0)).toHaveAttribute('aria-selected', 'true');
    await tab(0).press('End'); await expect(tab(9)).toHaveAttribute('aria-selected', 'true');
    await tab(9).press('Delete'); await expect(tab(8)).toHaveAttribute('aria-selected', 'true');
    await tab(8).press('Home'); await expect(home).toHaveAttribute('aria-selected', 'true');
    gone = '0'; await tab(0).click(); await expect(reader).toContainText('no longer in the library');
    await shot('gone'); await tab(0).click({ button: 'middle' });
    await expect(tab(2)).toHaveAttribute('aria-selected', 'true');
    works[1].trashedAt = 5; await tab(1).click(); await expect(reader).toContainText('in the trash');
    await tab(1).locator('..').getByRole('button').click();
    merged = '3'; await tab(3).click(); await expect(reader).toContainText('merged into another work');
    detached = '4'; await tab(4).click(); await expect(reader).toContainText('no longer attached');
    await tab(2).click({ button: 'right' }); await menu('Show in Library').click();
    await expect(row(2)).toHaveAttribute('aria-selected', 'true');
    await tab(2).click({ button: 'right' }); await menu('Close other tabs').click();
    await expect(strip.getByRole('tab')).toHaveCount(2);
    await tab(2).click(); await ready();
    await side('Info').click(); await button('Edit Venue').click();
    const venue = reader.getByLabel('Venue', { exact: true });
    await venue.fill('Field ecology'); await venue.press('Enter');
    await expect(button('Edit Venue')).toHaveText('Field ecology');
    await button('Edit Venue').click();
    await venue.fill('Unsent revision');
    await page.route('**/library/works/2?updatedAt=*', route => route.fulfill({ status: 503, json: { error: 'Offline' } }), { times: 1 });
    await venue.press('Enter');
    await expect(reader.locator('.item-value [role=alert]')).toContainText('Offline');
    const prompts = [];
    const stay = async dialog => { prompts.push(dialog.type()); await dialog.dismiss(); };
    page.on('dialog', stay);
    await page.locator('.sidebar .papers-link').click();
    await home.click();
    await tab(2).click();
    await expect(venue).toHaveValue('Unsent revision');
    await side('Notes').click(); await side('Info').click();
    await expect(venue).toHaveValue('Unsent revision');
    assert.deepEqual(prompts, ['confirm']);
    page.off('dialog', stay);
    await venue.press('Escape');
    // Closing the notes leaves the library's own pane alone, and the other way round.
    const toggle = reader.locator('.reading-toggle');
    await button('Close notes').click(); await expect(toggle).toBeFocused(); await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await home.click(); await expect(button('Edit Venue')).toHaveText('Field ecology');
    await button('Hide item pane').click();
    await tab(2).click(); await expect(reader.locator('.reading-right')).toHaveCount(0);
    await toggle.click(); await expect(reader.locator('.item-heading')).toBeVisible();
    await home.click(); await button('Show item pane').click(); await tab(2).click();
    for (const language of ['en', 'de', 'zh-CN']) {
      await page.evaluate(lang => localStorage.setItem('papilot:language', lang), language);
      await page.reload(); await ready();
      for (const width of [1440, 1100, 760, 390]) {
        await page.setViewportSize({ width, height: 840 });
        for (const colorScheme of ['light', 'dark']) {
          await page.emulateMedia({ colorScheme });
          await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe(colorScheme);
          await expect(reader.locator('.pdf-container')).toBeVisible();
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
          const phone = width <= 760;
          if (phone) {
            await expect(strip.getByRole('tab')).toHaveCount(0);
            if (language === 'en') {
              await button('Open PDFs').click();
              await expect(page.getByRole('menuitemradio', { name: works[2].title, exact: true })).toBeChecked();
              await page.keyboard.press('Escape');
            }
          }
          await shot([language, width, colorScheme].join('-'));
          if (width < 1440) {
            // Too narrow for both: the notes wait for the button, then lie over the page.
            const pane = reader.locator(phone ? '.reading-sheet' : '.reading-right[data-overlay]');
            await expect(pane).toHaveCount(0); await toggle.click();
            await pane.getByRole('tab').first().click(); await pane.locator('.reading-row').first().waitFor();
            if (!phone) assert.ok((await pane.boundingBox()).y >= (await toggle.boundingBox()).y + (await toggle.boundingBox()).height);
            await shot('notes-' + [language, width, colorScheme].join('-'));
            await pane.getByRole('tab').last().click(); await expect(pane.locator('.item-heading')).toBeVisible();
            await shot('item-' + [language, width, colorScheme].join('-'));
            await page.keyboard.press('Escape'); await expect(pane).toHaveCount(0);
          } else await expect(reader.locator('.reading-right:not([data-overlay])')).toBeVisible();
        }
      }
    }
    for (const platform of ['darwin', 'win32']) {
      await page.evaluate(platform => {
        localStorage.setItem('papilot:language', 'en');
        sessionStorage.setItem('desktop-platform', platform);
      }, platform);
      await page.setViewportSize({ width: platform === 'darwin' ? 850 : 1440, height: 900 });
      await page.reload(); await ready();
      await expect(page.locator('html')).toHaveAttribute('data-desktop', platform);
      const bounds = await strip.evaluate(row => {
        const list = row.querySelector('.panel-tabs');
        return { left: row.querySelector('[role=tab]').getBoundingClientRect().left,
          right: innerWidth - list.getBoundingClientRect().right, drag: getComputedStyle(row).getPropertyValue('-webkit-app-region') };
      });
      assert.equal(bounds.drag, 'drag');
      assert.ok(platform === 'darwin' ? bounds.left >= 92 : bounds.right >= 138, JSON.stringify(bounds));
      await shot(platform);
    }
    await tab(2).click({ button: 'right' }); await menu('Close all tabs').click();
    await expect(strip).toHaveCount(0);
    await expect(row(2)).toBeFocused();
    assert.deepEqual(errors, []);
    console.log('PASS: Reader tabs, navigation, persisted place, annotation filters, pages, outline and responsive panes.');
  } catch (error) {
    await shot('failure'); console.error(errors, (await page.locator('body').innerText()).slice(-500)); throw error;
  } finally { await page.context().close(); }
}
