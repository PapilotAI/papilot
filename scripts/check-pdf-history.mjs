import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';

// Automatic PDF jump navigation history: internal links, Contents, page input,
// Find in PDF, toolbar buttons, keyboard shortcuts, mouse side buttons,
// recompilation preservation/clamping, and clean mobile toolbar layout.
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-pdf-history-'));
const server = Fastify();
let browser;
try {
  const tex5 = String.raw`\documentclass[a4paper]{article}
\usepackage{amsmath}
\usepackage[colorlinks]{hyperref}
\begin{document}
\section{Introduction}
Opening text on page one. See Equation~\eqref{eq:energy} and citation~\cite{reader}.
\clearpage
\section{Equations}
\begin{equation}\label{eq:energy}E = mc^2\end{equation}
\clearpage
\section{Method}
UniqueFindToken appears only on page three.
\clearpage
\section{Discussion}
Discussion content on page four.
\clearpage
\section{References}
\begin{thebibliography}{9}
\bibitem{reader}Ada Reader. Jump history in practice. 2026.
\end{thebibliography}
\end{document}
`;
  const tex2 = String.raw`\documentclass[a4paper]{article}
\usepackage[colorlinks]{hyperref}
\begin{document}
\section{Shortened Draft}
Recompiled manuscript with only two pages.
\clearpage
\section{Second Page}
Final page after recompilation.
\end{document}
`;
  fs.writeFileSync(path.join(fixture, 'main.tex'), tex5);
  for (let pass = 0; pass < 2; pass++) execFileSync('pdflatex', ['-interaction=batchmode', '-halt-on-error', 'main.tex'], { cwd: fixture });
  const pdf5 = fs.readFileSync(path.join(fixture, 'main.pdf'));

  fs.writeFileSync(path.join(fixture, 'short.tex'), tex2);
  for (let pass = 0; pass < 2; pass++) execFileSync('pdflatex', ['-interaction=batchmode', '-halt-on-error', 'short.tex'], { cwd: fixture });
  const pdf2 = fs.readFileSync(path.join(fixture, 'short.pdf'));

  fs.mkdirSync('test-results', { recursive: true });
  await server.register(staticFiles, { root: path.resolve('dist') });
  const origin = await server.listen({ host: '127.0.0.1', port: 0 });
  browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
  const errors = [];

  async function open({ theme = 'light', platform = 'MacIntel', viewport = { width: 1440, height: 900 }, isMobile = false, hasTouch = false } = {}) {
    const page = await browser.newPage({ locale: 'en-US', viewport, isMobile, hasTouch });
    await page.addInitScript(({ theme, platform }) => {
      localStorage.setItem('papilot:language', 'en');
      localStorage.setItem('papilot:theme', theme);
      Object.defineProperty(navigator, 'platform', { value: platform, configurable: true });
    }, { theme, platform });
    page.on('pageerror', error => errors.push(error.message));

    let currentPdf = pdf5;
    let currentKey = 'build-1';
    let currentPages = Array.from({ length: 5 }, () => [595, 842]);
    let currentDocument = 'main.tex';
    const state = { version: 'test', projects: [{ id: 'paper', name: 'Paper', path: fixture }], tasks: [], requests: [], runtime: { connected: true, authenticated: true, models: [] } };
    const git = { branch: 'main', files: [] };

    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url()), json = value => route.fulfill({ json: value });
      if (url.pathname === '/api/state') return json(state);
      if (url.pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
      if (url.pathname === '/api/runtime/requirements') return json(readyRequirements);
      if (url.pathname === '/api/updates') return json({ currentVersion: 'test', latestVersion: null, phase: 'idle', checkedAt: 1, error: null, canUpdate: false });
      if (url.pathname.endsWith('/files')) return json({ document: currentDocument, files: [{ path: 'main.tex', name: 'main.tex' }, { path: 'short.tex', name: 'short.tex' }] });
      if (url.pathname.endsWith('/skills')) return json({ skills: [] });
      if (url.pathname.endsWith('/git')) return json(git);
      if (url.pathname.endsWith('/manuscript')) return json({ git, build: { status: 'ready', key: currentKey, document: currentDocument, pages: currentPages }, annotations: [] });
      if (url.pathname.endsWith('/manuscript.pdf')) return route.fulfill({ contentType: 'application/pdf', body: currentPdf });
      if (url.pathname.endsWith('/manuscript/words')) return route.fulfill({ status: 404, json: { error: 'Use PDF text' } });
      if (url.pathname === '/api/quick-notes') return json({ quickNotes: null });
      if (url.pathname === '/api/note-alternatives') return json({ noteAlternatives: true, noteAlternativeRange: 'few' });
      if (url.pathname === '/api/indirect-changes') return json({ indirectChanges: false });
      throw Error(`Unexpected fixture request ${url.pathname}`);
    });

    await page.goto(origin);
    await page.locator('.page[data-page-number="1"] .linkAnnotation[data-internal-link] a').first().waitFor();
    const toolbar = page.locator('.manuscript-pages .pdf-toolbar');
    const back = toolbar.getByRole('button', { name: 'Back in PDF', exact: true });
    const forward = toolbar.getByRole('button', { name: 'Forward in PDF', exact: true });
    const pageNumber = toolbar.getByRole('textbox', { name: 'Page number', exact: true });
    const container = page.locator('.manuscript-pages .pdf-container');
    const links = page.locator('.page[data-page-number="1"] .linkAnnotation[data-internal-link] a');

    return {
      page, toolbar, back, forward, pageNumber, container, links,
      recompileShorter() {
        currentPdf = pdf2;
        currentKey = 'build-2';
        currentPages = Array.from({ length: 2 }, () => [595, 842]);
      },
      switchDocument() {
        currentDocument = 'short.tex';
        currentPdf = pdf2;
        currentKey = 'build-short';
        currentPages = Array.from({ length: 2 }, () => [595, 842]);
      },
    };
  }

  // 1. Desktop light: internal links, Contents, page input, Find, keyboard shortcuts, mouse side buttons, recompilation.
  const desktop = await open({ theme: 'light', platform: 'MacIntel' });
  try {
    const { page, toolbar, back, forward, pageNumber, container, links } = desktop;
    await expect(back).toBeDisabled();
    await expect(forward).toBeDisabled();
    assert.ok(await toolbar.evaluate(el => el.clientHeight < 55), 'Desktop PDF toolbar stays on one row');

    // Internal link jump: page 1 -> page 2.
    await links.nth(0).click();
    await expect(pageNumber).toHaveValue('2');
    await expect(back).toBeEnabled();
    await expect(forward).toBeDisabled();

    // Toolbar Back -> page 1, Forward -> page 2.
    await back.click();
    await expect(pageNumber).toHaveValue('1');
    await expect(back).toBeDisabled();
    await expect(forward).toBeEnabled();
    await forward.click();
    await expect(pageNumber).toHaveValue('2');
    await expect(back).toBeEnabled();
    await expect(forward).toBeDisabled();

    // Contents jump: page 2 -> page 4.
    await toolbar.getByRole('button', { name: 'Contents', exact: true }).click();
    await page.getByRole('menu', { name: 'Contents', exact: true }).getByRole('menuitemradio', { name: /^Discussion/ }).click();
    await expect(pageNumber).toHaveValue('4');

    // Keyboard shortcuts on macOS: Cmd+[ / Cmd+] and Alt+ArrowLeft / Alt+ArrowRight.
    await container.focus();
    await page.keyboard.press('Meta+[');
    await expect(pageNumber).toHaveValue('2');
    await expect(back).toBeEnabled();
    await expect(forward).toBeEnabled();
    await page.screenshot({ path: 'test-results/pdf-history-desktop-light.png' });

    await page.keyboard.press('Alt+ArrowLeft');
    await expect(pageNumber).toHaveValue('1');
    await page.keyboard.press('Meta+]');
    await expect(pageNumber).toHaveValue('2');
    await page.keyboard.press('Alt+ArrowRight');
    await expect(pageNumber).toHaveValue('4');

    // Shortcuts must pause while typing in an editable input (Page number input).
    await pageNumber.focus();
    await page.keyboard.press('Alt+ArrowLeft');
    await expect(pageNumber).toHaveValue('4');

    // Page input jump clears Forward stack.
    await container.focus();
    await page.keyboard.press('Meta+[');
    await expect(pageNumber).toHaveValue('2');
    await expect(forward).toBeEnabled();
    await pageNumber.fill('5');
    await pageNumber.press('Enter');
    await expect(pageNumber).toHaveValue('5');
    await expect(back).toBeEnabled();
    await expect(forward).toBeDisabled();

    // Find in PDF jump: page 5 -> page 3.
    await page.locator('.pdf-rail').getByRole('button', { name: 'Find in PDF', exact: true }).click();
    const findInput = page.getByRole('textbox', { name: 'Search the PDF', exact: true });
    await findInput.fill('UniqueFindToken');
    await expect(pageNumber).toHaveValue('3');
    await page.getByRole('button', { name: 'Close search', exact: true }).click();

    // Mouse side buttons (Mouse4 = button 3 Back, Mouse5 = button 4 Forward) with preventDefault.
    const mouseNav = button => container.evaluate((el, button) => {
      const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button });
      const up = new MouseEvent('mouseup', { bubbles: true, cancelable: true, button });
      el.dispatchEvent(down);
      el.dispatchEvent(up);
      return { downPrevented: down.defaultPrevented, upPrevented: up.defaultPrevented };
    }, button);
    const backMouse = await mouseNav(3);
    assert.deepEqual(backMouse, { downPrevented: true, upPrevented: true });
    await expect(pageNumber).toHaveValue('5');
    const forwardMouse = await mouseNav(4);
    assert.deepEqual(forwardMouse, { downPrevented: true, upPrevented: true });
    await expect(pageNumber).toHaveValue('3');

    // Recompiling the same document with fewer pages preserves & clamps history.
    desktop.recompileShorter();
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(toolbar.locator('.pdf-pages')).toHaveText('/ 2');
    await expect(back).toBeEnabled();
    await back.click();
    await expect(pageNumber).toHaveValue('2');
  } finally { await desktop.page.close(); }

  // 2. Desktop dark (non-macOS platform): Alt+ArrowLeft/Right work, Cmd+[ does not, dark styling verified.
  const dark = await open({ theme: 'dark', platform: 'Linux x86_64' });
  try {
    const { page, toolbar, back, forward, pageNumber, container, links } = dark;
    await expect(back).toHaveAttribute('title', 'Back in PDF (Alt+←)');
    await expect(forward).toHaveAttribute('title', 'Forward in PDF (Alt+→)');
    await links.nth(1).click();
    await expect(pageNumber).toHaveValue('5');
    await container.focus();
    // Cmd+[ is macOS-only and must not trigger on Linux/Windows.
    await page.keyboard.press('Meta+[');
    await expect(pageNumber).toHaveValue('5');
    await page.keyboard.press('Alt+ArrowLeft');
    await expect(pageNumber).toHaveValue('1');
    await expect(forward).toBeEnabled();
    await page.screenshot({ path: 'test-results/pdf-history-desktop-dark.png' });
    await page.keyboard.press('Alt+ArrowRight');
    await expect(pageNumber).toHaveValue('5');
  } finally { await dark.page.close(); }

  // 3. Mobile viewport (390x844): uncluttered before jumping, Back/Forward appear after jump.
  const mobile = await open({ theme: 'light', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    const { page, toolbar, back, forward, pageNumber, links } = mobile;
    await expect(toolbar.locator('.pdf-history')).toBeHidden();
    await page.screenshot({ path: 'test-results/pdf-history-mobile-empty.png' });
    await links.nth(0).tap();
    await expect(pageNumber).toHaveValue('2');
    await expect(toolbar.locator('.pdf-history')).toBeVisible();
    await expect(back).toBeEnabled();
    const toolbarBox = await toolbar.boundingBox(), backBox = await back.boundingBox();
    assert.ok(toolbarBox && toolbarBox.height <= 50, `Mobile toolbar stays compact (height=${toolbarBox?.height})`);
    assert.ok(backBox && backBox.width >= 34 && backBox.height >= 34, 'Mobile Back button keeps comfortable touch target');
    await page.screenshot({ path: 'test-results/pdf-history-mobile-active.png' });
    await back.tap();
    await expect(pageNumber).toHaveValue('1');
    await expect(forward).toBeEnabled();
  } finally { await mobile.page.close(); }

  assert.deepEqual(errors, []);
  console.log('PASS: PDF jump history works across links, Contents, page input, Find, toolbar buttons, keyboard shortcuts, mouse side buttons, recompilation, dark theme and mobile.');
} finally {
  await browser?.close();
  await server.close();
  fs.rmSync(fixture, { recursive: true, force: true });
}
