import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { readyRequirements } from './required-tools-fixture.mjs';
import { chromium, expect, webkit } from './playwright.mjs';
import { annotatePdf, extractPdfAnnotations } from '../src/server/annotated-pdf.ts';

const server = Fastify();
let browser;
try {
  await server.register(staticFiles, { root: path.resolve('dist') });
  const origin = await server.listen({ host: '127.0.0.1', port: 0 });
  const pdf = fs.readFileSync('tests/fixtures/outline.pdf');
  const words = JSON.parse(fs.readFileSync('tests/fixtures/outline-words.json', 'utf8'));

  // Build a real ISO 32000 annotated PDF to upload through the UI.
  const annotatedPdf = await annotatePdf(pdf, [
    {
      id: 'ext-hl-1',
      page: 0,
      rect: [0.16, 0.2, 0.56, 0.23],
      rects: [[0.16, 0.2, 0.56, 0.23]],
      comment: 'Clarify the introduction.',
      group: 'green',
      author: 'Ada',
    },
    {
      id: 'ext-pt-2',
      page: 0,
      rect: [0.64, 0.34, 0.652, 0.348],
      kind: 'point',
      comment: 'Verify notation here',
    },
  ]);

  browser = process.env.PAPILOT_ANNOTATIONS_BROWSER === 'webkit' ? await webkit.launch()
    : await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
  fs.mkdirSync('test-results', { recursive: true });

  const profiles = [
    { name: 'desktop-light', mobile: false, theme: 'light', viewport: { width: 1440, height: 900 } },
    { name: 'desktop-dark', mobile: false, theme: 'dark', viewport: { width: 1440, height: 900 } },
    { name: 'mobile-dark', mobile: true, theme: 'dark', viewport: { width: 390, height: 844 } },
  ];

  for (const profile of profiles) {
    const page = await browser.newPage({
      locale: 'en-US',
      reducedMotion: 'reduce',
      viewport: profile.viewport,
      hasTouch: profile.mobile,
      isMobile: profile.mobile,
    });
    await page.addInitScript(theme => {
      localStorage.setItem('papilot:language', 'en');
      localStorage.setItem('papilot:theme', theme);
    }, profile.theme);

    const errors = [];
    const notes = [];
    const importedIds = new Set();
    const project = { id: 'paper', name: 'Paper', path: '/fixture/paper' };
    const state = { version: 'test', projects: [project], tasks: [], requests: [], runtime: { connected: true, authenticated: true, models: [] } };
    const git = { branch: 'main', files: [] };
    const document = 'main.tex';
    const build = { status: 'ready', key: 'pdf', document, pages: [[612, 792], [612, 792]] };

    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url());
      const json = value => route.fulfill({ json: value });
      if (url.pathname === '/api/state') return json({ ...state, manuscriptNoteCounts: { [project.id]: notes.length } });
      if (url.pathname === '/api/runtime/requirements') return json(readyRequirements);
      if (url.pathname === '/api/updates') return json({ currentVersion: 'test', latestVersion: null, phase: 'idle', checkedAt: 1, error: null, canUpdate: false });
      if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
      if (url.pathname.endsWith('/files')) return json({ document, files: [] });
      if (url.pathname.endsWith('/skills')) return json({ skills: [] });
      if (url.pathname.endsWith('/git')) return json(git);
      if (url.pathname.endsWith('/manuscript')) {
        return json({
          git,
          build,
          document,
          annotations: notes,
          noteSections: [{ id: 'intro', title: 'Introduction', level: 1, notes: notes.map(note => note.id) }],
        });
      }
      if (url.pathname.endsWith('/manuscript.pdf')) return route.fulfill({ contentType: 'application/pdf', body: pdf });
      if (url.pathname.endsWith('/manuscript/words')) return json(words[Number(url.searchParams.get('page'))]);
      if (url.pathname === '/api/note-alternatives') return json({ noteAlternatives: true, noteAlternativeRange: 'few' });
      if (url.pathname === '/api/indirect-changes') return json({ indirectChanges: false });
      if (url.pathname === '/api/quick-notes') return json({ quickNotes: null });
      if (url.pathname.endsWith('/manuscript/import-annotations')) {
        const body = route.request().postDataBuffer();
        assert.ok(body && body.length > 0, 'multipart body received');
        const start = body.indexOf(Buffer.from('%PDF-'));
        assert.ok(start >= 0, 'multipart body contains PDF payload');
        const end = body.lastIndexOf(Buffer.from('%%EOF'));
        assert.ok(end > start, 'multipart body contains complete PDF');
        const extracted = await extractPdfAnnotations(body.subarray(start, end + 6));
        const imported = [];
        let skippedDuplicates = 0;
        for (const item of extracted) {
          const dedupKey = item.sourceId || `${item.page}:${item.kind || ''}:${item.comment}`;
          if (importedIds.has(dedupKey)) {
            skippedDuplicates++;
            continue;
          }
          importedIds.add(dedupKey);
          const created = {
            id: `imported-${notes.length + 1}`,
            projectId: project.id,
            document,
            key: 'pdf',
            page: item.page,
            rect: item.rect,
            ...(item.rects.length ? { rects: item.rects } : {}),
            ...(item.group ? { group: item.group } : {}),
            ...(item.kind ? { kind: item.kind } : {}),
            ...(item.author ? { author: { id: 'pdf-import', name: item.author } } : {}),
            comment: item.comment,
            quote: item.rects.length ? 'Introduction passage' : '',
            source: null,
            createdAt: notes.length + 1,
          };
          notes.push(created);
          imported.push(created);
        }
        return json({ imported, skippedDuplicates, skippedOutOfRange: 0, totalFound: extracted.length });
      }
      throw Error(`Unexpected fixture request ${url.pathname}`);
    });

    page.on('pageerror', error => errors.push(error.message));
    try {
      await page.goto(origin);
      const shareButton = page.getByRole('button', { name: 'Share', exact: true });
      await expect(shareButton).toBeVisible();

      // Open Share menu and verify both Export and Import entries are present.
      await shareButton.click();
      const exportItem = page.getByRole('menuitem', { name: 'Export PDF with notes', exact: true });
      const importItem = page.getByRole('menuitem', { name: 'Import notes from PDF…', exact: true });
      await expect(exportItem).toBeVisible();
      await expect(exportItem).toBeDisabled();
      await expect(importItem).toBeVisible();
      await expect(importItem).toBeEnabled();

      if (profile.name === 'desktop-light') {
        await page.screenshot({ animations: 'disabled', path: 'test-results/pdf-annotation-import-menu-desktop-light.png' });
      }

      // Upload annotated PDF via the native file chooser triggered by Import notes from PDF…
      const [chooser] = await Promise.all([
        page.waitForEvent('filechooser'),
        importItem.click(),
      ]);
      await chooser.setFiles({
        name: 'coauthor-annotated.pdf',
        mimeType: 'application/pdf',
        buffer: Buffer.from(annotatedPdf),
      });

      // Verify accessible status notice and rendered marks on the Manuscript PDF.
      const statusToast = page.locator('.toast.toast-status[role="status"]');
      await expect(statusToast).toBeVisible();
      await expect(statusToast).toContainText('Imported 2 notes');

      await expect(page.locator('.note-layer .note-tag')).toHaveCount(2);
      await expect(page.locator('.note-layer .note-mark')).toHaveCount(1);
      await expect(page.locator('.note-layer .note-point')).toHaveCount(1);

      // Open My notes panel and verify both imported notes are listed.
      const libraryButton = page.getByRole('button', { name: /^My notes(?: · .+)?$/ });
      await libraryButton.click();
      const library = page.getByRole('complementary', { name: 'PDF note library' });
      await expect(library.getByText('Clarify the introduction.')).toBeVisible();
      await expect(library.getByText('Verify notation here')).toBeVisible();

      await page.screenshot({ animations: 'disabled', path: `test-results/pdf-annotation-import-${profile.name}.png` });

      // Dismiss the status notice with its accessible button.
      await statusToast.getByRole('button', { name: 'Dismiss notice', exact: true }).click();
      await expect(statusToast).toHaveCount(0);

      // Re-importing the same PDF reports duplicates cleanly (on desktop-light).
      if (profile.name === 'desktop-light') {
        await shareButton.click();
        const [reChooser] = await Promise.all([
          page.waitForEvent('filechooser'),
          page.getByRole('menuitem', { name: 'Import notes from PDF…', exact: true }).click(),
        ]);
        await reChooser.setFiles({
          name: 'coauthor-annotated.pdf',
          mimeType: 'application/pdf',
          buffer: Buffer.from(annotatedPdf),
        });
        await expect(statusToast).toBeVisible();
        await expect(statusToast).toContainText('All annotations in this PDF are already present');
        await expect(page.locator('.note-layer .note-tag')).toHaveCount(2);
      }

      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  }
  console.log('PDF annotation import UI checks passed across desktop (light/dark) and mobile (dark).');
} finally {
  await browser?.close();
  await server.close();
}
