import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { afterRender, chromium, expect } from './playwright.mjs';

// Verifies:
// 1. Cold-window notification click handoff: with a DIFFERENT saved/newest task
//    ('task-existing'), takeOpenTask() returning 'task-cold' before /api/state
//    loads queues and opens 'task-cold' once the snapshot arrives (and does not
//    replay on a later onOpenTask wake-up once consumed).
// 2. Sidebar focus protection: with a sidebar task button focused, Cmd+F and
//    Cmd+= do NOT steal focus into the built-in browser Find bar or browser zoom.
// 3. Built-in Browser In-Page Find bar (WebContents shortcut & focused panel
//    Cmd+F, Chromium -1 unchanged-field match counter, Enter/Shift+Enter, 0/0
//    state, Esc close + stopFind cleanup, and clean closeTab without rejections).
// 4. Per-tab Browser Zoom via shortcuts/menu with ZERO persistent zoom controls
//    and ZERO toolbar Find button, plus transient pointer-events: none
//    ZoomIndicator pill rendered strictly ABOVE .browser-viewport (never
//    occluded by Electron's native WebContentsView!) with 1500ms auto-hide
//    across Light, True-Black OLED Dark, and narrow widths.
const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });

// Keep 'task-cold' OLDER than 'task-existing' and pre-seed localStorage with
// 'task-existing' so cold-window notification delivery is strictly required to
// select 'task-cold'.
const tasks = [
  {
    id: 'task-cold',
    projectId: 'paper',
    title: 'Cold notification target',
    instructions: 'Verify cold-window notification click delivery',
    status: 'waiting_input',
    createdAt: 1000,
    updatedAt: 1000,
  },
  {
    id: 'task-existing',
    projectId: 'paper',
    title: 'Polish introduction',
    instructions: 'Tighten opening paragraph',
    status: 'done',
    createdAt: 3000,
    updatedAt: 3000,
  },
];

const git = { branch: 'main', upstream: null, ahead: 0, behind: 0, files: [], head: null };
const errors = [];
fs.mkdirSync('test-results', { recursive: true });

function installMock(page, archivedOnly = false) {
  return page.addInitScript(archivedOnly => {
    // Seed a different saved task so the default selection would be 'task-existing'.
    if (archivedOnly) localStorage.removeItem('papilot:task');
    else localStorage.setItem('papilot:task', 'task-existing');

    const stateListeners = new Set();
    const findListeners = new Set();
    const shortcutListeners = new Set();
    const openTaskListeners = new Set();
    let pendingOpenTask = 'task-cold';
    let nextFindReqId = 1;
    let findStep = 0;
    let tabs = [
      {
        tabId: 'tab-arxiv',
        projectId: 'paper',
        url: 'https://arxiv.org/abs/2401.12345',
        title: 'Fast Attention — arXiv',
        loading: false,
        canGoBack: true,
        canGoForward: false,
        zoomFactor: 1,
        visible: true,
      },
    ];
    let activeTabId = 'tab-arxiv';
    const zoomSteps = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
    const stepZoom = (current, dir) => {
      if (dir === 'reset') return 1;
      if (dir === 'in') return zoomSteps.find(s => s > current + 0.005) ?? 3;
      for (let i = zoomSteps.length - 1; i >= 0; i--) if (zoomSteps[i] < current - 0.005) return zoomSteps[i];
      return 0.5;
    };
    const emitState = () => {
      const snap = { projectId: 'paper', tabs: tabs.map(t => ({ ...t })), activeTabId };
      for (const fn of stateListeners) fn(snap);
    };

    window.__findCalls = [];
    window.__stopFindCalls = [];
    window.__zoomCalls = [];
    window.__emitBrowserShortcut = payload => {
      for (const fn of shortcutListeners) fn(payload);
    };
    window.__emitOpenTaskWakeup = taskId => {
      for (const fn of openTaskListeners) fn(taskId);
    };

    window.papilotDesktop = {
      platform: 'darwin',
      minimize() {},
      maximize() {},
      close() {},
      onZoom(listener) {
        window.__menuZoom = listener;
        return () => { delete window.__menuZoom; };
      },
      async takeOpenTask() {
        const value = pendingOpenTask;
        pendingOpenTask = null;
        if (archivedOnly && value) {
          await new Promise(resolve => { window.__releaseStartup = resolve; });
        }
        return value;
      },
      onOpenTask(listener) {
        openTaskListeners.add(listener);
        return () => openTaskListeners.delete(listener);
      },
      browser: {
        async list() { return { projectId: 'paper', tabs: tabs.map(t => ({ ...t })), activeTabId }; },
        async createTab(_projectId, options = {}) {
          const tab = {
            tabId: 'tab-new-' + (tabs.length + 1),
            projectId: 'paper',
            url: options.url || '',
            title: options.url || 'New tab',
            loading: false,
            canGoBack: false,
            canGoForward: false,
            zoomFactor: 1,
            visible: true,
          };
          tabs = [...tabs, tab];
          activeTabId = tab.tabId;
          emitState();
          return tab;
        },
        async selectTab(_projectId, tabId) {
          activeTabId = tabId;
          emitState();
          return { projectId: 'paper', tabs: tabs.map(t => ({ ...t })), activeTabId };
        },
        async closeTab(_projectId, tabId) {
          tabs = tabs.filter(t => t.tabId !== tabId);
          activeTabId = tabs[0]?.tabId || null;
          emitState();
          return { projectId: 'paper', tabs: tabs.map(t => ({ ...t })), activeTabId };
        },
        async navigate(_projectId, tabId, address) {
          tabs = tabs.map(t => t.tabId === tabId ? { ...t, url: address, title: address } : t);
          emitState();
          return tabs.find(t => t.tabId === tabId);
        },
        async action(_projectId, tabId, action) {
          const tab = tabs.find(t => t.tabId === tabId);
          if (action === 'reload') {
            tab.documentGeneration = (tab.documentGeneration ?? 0) + 1;
            emitState();
          }
          return tab;
        },
        async find(projectId, tabId, text, options = {}) {
          const requestId = nextFindReqId++;
          window.__findCalls.push({ projectId, tabId, text, options, requestId });
          setTimeout(() => {
            if (text === 'zzzz-no-match') {
              for (const fn of findListeners) {
                fn({ projectId, tabId, requestId, activeMatchOrdinal: -1, matches: 0, finalUpdate: true });
              }
              return;
            }
            if (options.findNext) {
              findStep = 1;
              for (const fn of findListeners) {
                fn({ projectId, tabId, requestId, activeMatchOrdinal: 1, matches: 4, finalUpdate: true });
              }
            } else {
              findStep = options.forward === false
                ? (findStep <= 1 ? 4 : findStep - 1)
                : (findStep >= 4 ? 1 : findStep + 1);
              // Simulate Chromium's -1 unchanged matches count on follow-up steps.
              for (const fn of findListeners) {
                fn({ projectId, tabId, requestId, activeMatchOrdinal: findStep, matches: -1, finalUpdate: true });
              }
            }
          }, 10);
          return requestId;
        },
        async stopFind(projectId, tabId) {
          window.__stopFindCalls.push({ projectId, tabId });
          // Simulate rejecting if tab was already deleted to verify renderer handles it without unhandled rejection.
          if (!tabs.some(t => t.tabId === tabId)) {
            throw new Error(`Browser tab "${tabId}" does not exist.`);
          }
        },
        async setZoom(projectId, tabId, zoom) {
          window.__zoomCalls.push({ projectId, tabId, zoom });
          tabs = tabs.map(t => {
            if (t.tabId !== tabId) return t;
            const nextZoom = typeof zoom === 'number' ? zoom : stepZoom(t.zoomFactor, zoom);
            return { ...t, zoomFactor: nextZoom };
          });
          emitState();
          return tabs.find(t => t.tabId === tabId);
        },
        async setLayout() {},
        async downloads() { return []; },
        async controlState() { return { projectId: 'paper', tabs: [] }; },
        async takeOver() { return { projectId: 'paper', tabs: [] }; },
        async dialogs() { return []; },
        async respondDialog() { return true; },
        async showDownload() { return true; },
        async readDownload() { return null; },
        async academicSnapshot() { return null; },
        async pickElement() { return { status: 'cancelled' }; },
        async cancelPicker() {},
        onState(listener) { stateListeners.add(listener); return () => stateListeners.delete(listener); },
        onDownload() { return () => {}; },
        onControl() { return () => {}; },
        onDialogs() { return () => {}; },
        onRevealTab() { return () => {}; },
        onFindResult(listener) { findListeners.add(listener); return () => findListeners.delete(listener); },
        onShortcut(listener) { shortcutListeners.add(listener); return () => shortcutListeners.delete(listener); },
      },
    };
  }, archivedOnly);
}

async function checkToolbarGeometry(toolbar) {
  const { bounds, scrollWidth, clientWidth, form, input, indicator, buttons } = await toolbar.evaluate(el => {
    const box = node => node.getBoundingClientRect().toJSON();
    const pill = el.querySelector('.browser-zoom-indicator.is-visible');
    return {
      bounds: box(el), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth,
      form: box(el.querySelector('.browser-address-form')),
      input: box(el.querySelector('.browser-address')),
      indicator: pill?.getClientRects().length ? box(pill) : null,
      buttons: [...el.querySelectorAll('button')].filter(node => node.getClientRects().length)
        .map(node => ({ name: node.getAttribute('aria-label'), rect: box(node) })),
    };
  });
  assert.ok(form.width >= 40, `Address form shrank to ${form.width}px`);
  assert.ok(scrollWidth <= clientWidth, `Toolbar overflowed by ${scrollWidth - clientWidth}px`);
  assert.ok(input.width > 0 && input.left >= form.left && input.right <= form.right, 'Address input must fit its form');
  const occupied = [{ name: 'address input', rect: input }];
  if (indicator) occupied.push({ name: 'zoom indicator', rect: indicator });
  for (const { name, rect } of buttons) {
    assert.ok(rect.left >= bounds.left && rect.right <= bounds.right, name + ' must fit');
    for (const other of occupied) {
      assert.ok(rect.left >= other.rect.right || rect.right <= other.rect.left
        || rect.top >= other.rect.bottom || rect.bottom <= other.rect.top, name + ' overlaps ' + other.name);
    }
    occupied.push({ name, rect });
  }
  if (indicator) {
    assert.ok(indicator.left >= form.left && indicator.right <= form.right
      && indicator.top >= form.top && indicator.bottom <= form.bottom, 'Zoom indicator must fit inside the address form');
  }
  return indicator;
}

async function checkMinimumToolbar(page) {
  const resizer = page.getByRole('separator', { name: 'Resize side panels' });
  await resizer.press('End');
  assert.equal(await resizer.getAttribute('aria-valuenow'), '300');
  const panel = page.locator('.browser-panel');
  const toolbar = panel.locator('.browser-toolbar');
  assert.equal((await page.locator('.panel-column[data-side=right]').boundingBox()).width, 300);
  for (const name of ['Reload page', 'Pick element or region', 'Send to paper']) {
    const button = toolbar.getByRole('button', { name });
    assert.ok(await button.isVisible() && await button.isEnabled(), name);
  }

  assert.equal(await toolbar.getByRole('button', { name: 'Find in page' }).count(), 0, 'Toolbar must not include a Find button');
  assert.equal(await toolbar.locator('.browser-zoom-controls').count(), 0, 'Toolbar must not include persistent zoom controls');

  // Exercise both zooming in and resetting to 100% with the transient indicator.
  for (const direction of ['in', 'reset']) {
    await page.evaluate(direction => window.papilotDesktop.browser.setZoom('paper', 'tab-arxiv', direction), direction);
    await page.waitForFunction(percent => document.querySelector('.browser-zoom-indicator.is-visible')?.textContent === percent,
      direction === 'in' ? '110%' : '100%');
    const indicator = await checkToolbarGeometry(toolbar);
    assert.equal(await toolbar.locator('.browser-zoom-controls').count(), 0, 'No persistent zoom controls when zoomed');
    assert.ok(indicator, `Transient zoom indicator should be visible for ${direction} at minimum width`);
    await panel.screenshot({ path: 'test-results/browser-find-zoom-300-' + direction + '.png', animations: 'disabled' });
  }
}

async function createContext({ locale = 'en-US', hasTouch = false, archivedOnly = false } = {}) {
  const context = await browser.newContext({ locale, hasTouch, viewport: { width: 1360, height: 840 } });
  let firstState = true;
  await context.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/runtime/requirements') return route.fulfill({ json: readyRequirements });
    if (url.pathname === '/api/state') {
      if (firstState && !archivedOnly) {
        firstState = false;
        // Delay first snapshot to verify cold-window takeOpenTask() is queued until loaded!
        await new Promise(resolve => setTimeout(resolve, 160));
      }
      return route.fulfill({
        json: {
          version: '0.18.0',
          csrf: 'fixture',
          browserBridge: true,
          projects: [
            { id: 'paper', name: 'Fixture paper', path: '/papers/fixture', createdAt: 1 },
            { id: 'second', name: 'Second paper', path: '/papers/second', createdAt: 2 },
          ],
          tasks: archivedOnly ? tasks.map(task => ({ ...task, archivedAt: 4000 })) : tasks,
          requests: [],
          runtime: { connected: true, authenticated: true, account: null, error: null, models: [] },
        },
      });
    }
    if (url.pathname.startsWith('/api/tasks/') && url.pathname.endsWith('/timeline')) return route.fulfill({ json: { items: [], requests: [] } });
    if (url.pathname === '/api/updates') return route.fulfill({ json: { currentVersion: '0.18.0', latestVersion: '0.18.0', phase: 'idle' } });
    if (url.pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (url.pathname.endsWith('/skills')) return route.fulfill({ json: { skills: [] } });
    if (url.pathname.endsWith('/manuscript')) return route.fulfill({ json: { git, build: { status: 'failed', error: 'Fixture preview' }, annotations: [] } });
    if (url.pathname.endsWith('/git')) return route.fulfill({ json: git });
    return route.fulfill({ json: {} });
  });

  return context;
}

const url = `http://127.0.0.1:${server.server.address().port}`;

async function checkZoomedToolbar(locale, width, hasTouch) {
  const context = await createContext({ locale, hasTouch });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  await installMock(page);
  // The right column has a 1px border outside the browser panel.
  await page.addInitScript(width => localStorage.setItem('papilot:panels', JSON.stringify({
    groups: [{ id: 'g1', dock: 'right', tabs: ['new'], selected: 'new' }], sizes: { right: width + 1 },
  })), width);
  await page.goto(url);
  await page.getByRole('tab', { name: /Fast Attention/ }).click();
  const toolbar = page.locator('.browser-toolbar');
  await toolbar.waitFor();
  assert.equal(await page.locator('html').getAttribute('lang'), locale);
  assert.equal(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), hasTouch);
  assert.equal((await toolbar.boundingBox()).width, width);
  assert.equal(await toolbar.locator('.browser-action-btn:visible:enabled:not([aria-disabled=true])').count(), 2);
  assert.equal(await toolbar.getByRole('button', { name: 'Find in page' }).count(), 0);
  await page.evaluate(() => window.papilotDesktop.browser.setZoom('paper', 'tab-arxiv', 'in'));
  await page.waitForFunction(() => document.querySelector('.browser-zoom-indicator.is-visible')?.textContent === '110%');
  assert.equal(await toolbar.locator('.browser-zoom-controls').count(), 0);
  const indicator = await checkToolbarGeometry(toolbar);
  assert.ok(indicator, `Transient zoom indicator should fit at ${locale}/${width}px`);
  await toolbar.screenshot({ path: `test-results/browser-find-zoom-${locale}-${width}.png`, animations: 'disabled' });
  await context.close();
}

try {
  const context = await createContext();
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  await installMock(page);
  await page.goto(url);

  // 1. Cold-window notification click overrides seeded 'task-existing' and opens 'task-cold'.
  const coldTaskRow = page.locator('.task-row[data-task="task-cold"] .task-link[aria-current="page"]');
  await coldTaskRow.waitFor({ timeout: 5000 });

  // Manually switch to 'task-existing', then emit a stale onOpenTask wake-up after slot is already consumed:
  // it must NOT replay 'task-cold'.
  const existingTaskBtn = page.locator('.task-row[data-task="task-existing"] .task-link');
  await existingTaskBtn.click();
  await page.locator('.task-row[data-task="task-existing"] .task-link[aria-current="page"]').waitFor();
  await page.evaluate(() => window.__emitOpenTaskWakeup('task-cold'));
  await page.waitForTimeout(80);
  assert.equal(await page.locator('.task-row[data-task="task-existing"] .task-link[aria-current="page"]').count(), 1, 'Already-consumed notification must not replay');

  // Switch back to manuscript and show the browser tab.
  await page.getByRole('button', { name: 'Fixture paper' }).first().click().catch(() => {});
  await page.getByRole('tab', { name: /Fast Attention/ }).click();
  await page.locator('.browser-panel').waitFor();

  // Clean toolbar: no Find button, no persistent zoom controls, no resting zoom indicator.
  assert.equal(await page.locator('.browser-toolbar').getByRole('button', { name: 'Find in page' }).count(), 0);
  assert.equal(await page.locator('.browser-zoom-controls').count(), 0);
  assert.equal(await page.locator('.browser-zoom-indicator').count(), 0);

  // 2. Focus a sidebar task button: Cmd+F and Cmd+= must NOT steal shortcuts into Browser Find or Zoom!
  await existingTaskBtn.focus();
  await page.keyboard.press('Meta+f');
  await page.keyboard.press('Meta+Equal');
  await page.waitForTimeout(60);
  assert.equal(await page.locator('search.browser-find-bar').count(), 0, 'Cmd+F with sidebar focus must not open browser find');
  assert.equal(await page.locator('.browser-zoom-indicator').count(), 0, 'Cmd+= with sidebar focus must not zoom browser');
  assert.equal(await page.evaluate(() => window.__zoomCalls.length), 0, 'Sidebar Cmd+= must not invoke browser.setZoom');

  // 3. Open Find bar via WebContentsView shortcut forwarding and wait for actual focus.
  await page.evaluate(() => {
    window.__emitBrowserShortcut({ projectId: 'paper', tabId: 'tab-arxiv', action: 'find' });
  });
  const findBar = page.locator('search.browser-find-bar');
  await findBar.waitFor();
  const findInput = findBar.locator('input[type="search"]');
  await findInput.waitFor();
  await page.waitForFunction(() => document.activeElement?.matches('search.browser-find-bar input[type="search"]'));

  // Verify accessible name & typing finds matches.
  assert.equal(await page.getByRole('searchbox', { name: 'Find in page' }).count(), 1);
  await findInput.fill('attention');
  await page.waitForFunction(() => document.querySelector('.browser-find-count[role="status"]')?.textContent?.trim() === '1/4');

  // Enter steps forward and preserves total matches when Chromium sends matches: -1.
  await findInput.press('Enter');
  await page.waitForFunction(() => document.querySelector('.browser-find-count')?.textContent?.trim() === '2/4');

  // Shift+Enter steps backward.
  await findInput.press('Shift+Enter');
  await page.waitForFunction(() => document.querySelector('.browser-find-count')?.textContent?.trim() === '1/4');

  // Escape during IME composition belongs to the input method.
  for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
    await findInput.dispatchEvent('keydown', { key: 'Escape', ...composition });
    await expect(findInput).toBeFocused();
  }

  // Close from each button, then reopen via keyboard without manually refocusing the panel.
  const reloadButton = page.locator('.browser-toolbar').getByRole('button', { name: 'Reload page' });
  for (const name of ['Next match', 'Previous match', 'Close find bar']) {
    const beforeClose = await page.evaluate(() => window.__stopFindCalls.length);
    const button = findBar.getByRole('button', { name });
    if (name === 'Previous match') await page.keyboard.press('Tab');
    else await button.click();
    if (name !== 'Close find bar') {
      await expect(button).toBeFocused();
      await page.keyboard.press('Escape');
    }
    await expect(findBar).toHaveCount(0);
    assert.equal(await page.evaluate(() => window.__stopFindCalls.length), beforeClose + 1);
    await expect(reloadButton).toBeFocused();
    await page.keyboard.press(name === 'Previous match' ? 'Control+f' : 'Meta+f');
    await expect(findInput).toBeFocused();
    await expect(findBar.locator('.browser-find-count')).toHaveText('1/4');
  }

  // Same-URL navigation clears native Find. Reopening via Cmd+F runs the retained query afresh.
  const beforeReload = await page.evaluate(() => window.__findCalls.length);
  await reloadButton.click();
  await findBar.waitFor({ state: 'detached', timeout: 3000 });
  await expect(reloadButton).toBeFocused();
  await page.keyboard.press('Meta+f');
  await expect(findInput).toBeFocused();
  await page.waitForFunction(() => document.querySelector('.browser-find-count')?.textContent === '1/4');
  assert.equal(await page.evaluate(() => window.__findCalls.length), beforeReload + 1);
  await findInput.focus();

  // 4. With focus inside the browser panel (findInput), Cmd+= zooms the browser tab!
  await page.keyboard.press('Meta+Equal');
  const pill = page.locator('.browser-zoom-indicator.is-visible');
  await pill.waitFor();
  assert.equal((await pill.textContent())?.trim(), '110%');
  assert.equal(await pill.evaluate(el => getComputedStyle(el).pointerEvents), 'none');
  assert.equal(await page.locator('.browser-zoom-controls').count(), 0, 'No persistent zoom controls even when zoomed');

  // CRITICAL Electron WebContentsView occlusion check: ZoomIndicator MUST sit strictly
  // above .browser-viewport so native WebContentsView can never cover it!
  const pillBox = await pill.boundingBox();
  const viewportBox = await page.locator('.browser-viewport').boundingBox();
  assert.ok(pillBox && viewportBox, 'Both ZoomIndicator pill and browser viewport should have bounding boxes');
  assert.ok(
    pillBox.y + pillBox.height <= viewportBox.y + 1,
    `ZoomIndicator bottom (${pillBox.y + pillBox.height}) must be above .browser-viewport top (${viewportBox.y}) so Electron WebContentsView never occludes it`,
  );

  const narrowAddressBox = await page.locator('.browser-address').boundingBox();
  assert.ok(narrowAddressBox && narrowAddressBox.width >= 48, `Address bar should stay readable at narrow width, got ${narrowAddressBox?.width}`);
  await page.locator('.browser-panel').screenshot({ path: 'test-results/browser-find-zoom-narrow.png', animations: 'disabled' });

  // Widen side panel to >= 520px to verify clean toolbar (no Find button, no persistent zoom bar) + Find bar + chrome ZoomIndicator in Light & OLED Dark!
  const resizer = page.getByRole('separator', { name: 'Resize side panels' });
  const resizerBox = await resizer.boundingBox();
  assert.ok(resizerBox, 'Side panel resizer should be visible');
  await page.mouse.move(resizerBox.x + resizerBox.width / 2, resizerBox.y + resizerBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(resizerBox.x - 260, resizerBox.y + resizerBox.height / 2, { steps: 6 });
  await page.mouse.up();

  await findInput.focus();
  await page.keyboard.press('Meta+Equal');
  await page.waitForFunction(() => document.querySelector('.browser-zoom-indicator.is-visible')?.textContent?.trim() === '125%');
  assert.equal(await page.locator('.browser-zoom-controls').count(), 0);
  await page.locator('.browser-panel').screenshot({ path: 'test-results/browser-find-zoom-light.png', animations: 'disabled' });

  // True-black OLED dark mode screenshot.
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await page.keyboard.press('Meta+Equal');
  await page.waitForFunction(() => document.querySelector('.browser-zoom-indicator.is-visible')?.textContent?.trim() === '150%');
  assert.equal(await page.locator('.browser-zoom-controls').count(), 0);
  await page.locator('.browser-panel').screenshot({ path: 'test-results/browser-find-zoom-dark.png', animations: 'disabled' });

  // Verify 0/0 zero-match state disables Prev/Next buttons without accent highlight.
  await findInput.fill('zzzz-no-match');
  await page.waitForFunction(() => document.querySelector('.browser-find-count[data-empty="true"]')?.textContent?.trim() === '0/0');
  assert.equal(await page.getByRole('button', { name: 'Next match' }).isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: 'Previous match' }).isDisabled(), true);

  // Verify ZoomIndicator auto-hides after 1500ms.
  await page.waitForTimeout(1800);
  assert.equal(await page.locator('.browser-zoom-indicator.is-visible').count(), 0);

  // Verify keyboard & desktop menu zoom stay in the browser tab across reset, step out/in, and 50%/300% limits.
  await page.emulateMedia({ colorScheme: 'light' });
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
  const appearance = () => page.evaluate(() => localStorage.getItem('papilot:appearance'));
  const initialAppearance = await appearance();

  await page.keyboard.press('Meta+0');
  await page.waitForFunction(() => document.querySelector('.browser-zoom-indicator.is-visible')?.textContent?.trim() === '100%');
  await page.keyboard.press('Meta+Minus');
  await page.waitForFunction(() => document.querySelector('.browser-zoom-indicator.is-visible')?.textContent?.trim() === '90%');
  await page.evaluate(() => window.__menuZoom('in'));
  await page.waitForFunction(() => document.querySelector('.browser-zoom-indicator.is-visible')?.textContent?.trim() === '100%');
  await page.evaluate(() => window.__menuZoom('in'));
  await page.waitForFunction(() => document.querySelector('.browser-zoom-indicator.is-visible')?.textContent?.trim() === '110%');

  for (const { start, limit, stepKey, reverseKey, reverseDir } of [
    { start: 0.67, limit: '50%', stepKey: 'Control+Minus', reverseKey: 'Control+Equal', reverseDir: 'in' },
    { start: 2.5, limit: '300%', stepKey: 'Control+Equal', reverseKey: 'Control+Minus', reverseDir: 'out' },
  ]) {
    const startPercent = Math.round(start * 100) + '%';
    await page.evaluate(zoom => window.papilotDesktop.browser.setZoom('paper', 'tab-arxiv', zoom), start);
    await page.waitForFunction(pct => document.querySelector('.browser-zoom-indicator.is-visible')?.textContent?.trim() === pct, startPercent);
    for (const route of ['keyboard', 'menu']) {
      await page.keyboard.press(stepKey);
      await page.waitForFunction(pct => document.querySelector('.browser-zoom-indicator.is-visible')?.textContent?.trim() === pct, limit);
      if (route === 'keyboard') await page.keyboard.press(reverseKey);
      else await page.evaluate(direction => window.__menuZoom(direction), reverseDir);
      assert.equal(await appearance(), initialAppearance, `${route} changed app zoom at ${limit}`);
      await page.waitForFunction(pct => document.querySelector('.browser-zoom-indicator.is-visible')?.textContent?.trim() === pct, startPercent);
    }
  }
  await page.keyboard.press('Meta+0');
  await page.waitForFunction(() => document.querySelector('.browser-zoom-indicator.is-visible')?.textContent?.trim() === '100%');
  assert.equal(await page.locator('.browser-zoom-controls').count(), 0);

  // Escape closes Find bar, invokes stopFind to clear highlights, and restores toolbar focus.
  await findInput.focus();
  const beforeEscape = await page.evaluate(() => window.__stopFindCalls.length);
  await findInput.press('Escape');
  await page.waitForFunction(() => document.querySelectorAll('search.browser-find-bar').length === 0);
  assert.equal(await page.evaluate(() => window.__stopFindCalls.length), beforeEscape + 1);
  await expect(reloadButton).toBeFocused();

  await checkMinimumToolbar(page);

  // Re-open Find bar via shortcut, then close the browser tab directly: stopFind cleanup on unmount must not throw an unhandled rejection!
  await reloadButton.focus();
  await page.keyboard.press('Meta+f');
  await findBar.waitFor();
  await page.locator('.panel-tab', { hasText: 'Fast Attention' }).getByRole('button', { name: /Close/i }).click();
  await page.waitForFunction(() => document.querySelectorAll('.browser-panel').length === 0);
  await page.waitForTimeout(50);

  await context.close();

  // No saved task, no automatic target. The first manual choice must invalidate the outstanding pull.
  const startup = await createContext({ archivedOnly: true });
  const archived = await startup.newPage();
  archived.on('pageerror', error => errors.push(error.message));
  await installMock(archived, true);
  await archived.goto(url);
  await archived.waitForFunction(() => typeof window.__releaseStartup === 'function');
  await archived.getByRole('button', { name: 'Show archived tasks' }).click();
  const manual = archived.locator('.task-row[data-task="task-existing"] .task-link');
  await manual.click();
  await archived.locator('.task-row[data-task="task-existing"] .task-link[aria-current="page"]').waitFor();
  await archived.evaluate(() => window.__releaseStartup());
  await afterRender(archived);
  await afterRender(archived);
  assert.equal(await manual.getAttribute('aria-current'), 'page', 'Delayed startup pull overrode manual archived task');
  await archived.close();

  // Switching between manuscripts leaves the selected task empty throughout.
  const documents = await startup.newPage();
  documents.on('pageerror', error => errors.push(error.message));
  await installMock(documents, true);
  await documents.goto(url);
  await documents.waitForFunction(() => typeof window.__releaseStartup === 'function');
  const selection = () => documents.evaluate(() => [localStorage.getItem('papilot:project'), localStorage.getItem('papilot:task')]);
  await documents.locator('.manuscript-link[aria-current="page"]').waitFor();
  assert.deepEqual(await selection(), ['paper', '']);
  await documents.getByRole('button', { name: 'Document: Fixture paper' }).click();
  await documents.getByRole('menuitemradio', { name: 'Second paper', exact: true }).click();
  await documents.getByRole('button', { name: 'Document: Second paper' }).waitFor();
  await afterRender(documents);
  assert.deepEqual(await selection(), ['second', '']);
  await documents.evaluate(() => window.__releaseStartup());
  await afterRender(documents);
  await afterRender(documents);
  assert.deepEqual(await selection(), ['second', ''], 'Delayed startup pull overrode manual document switch');
  await startup.close();

  await checkZoomedToolbar('fr', 520, false);
  await checkZoomedToolbar('en', 300, true);

  assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join('; ')}`);
  console.log('PASS: Cold-window notification delivery, sidebar focus safety, Browser Find & transient chrome ZoomIndicator pill');
} finally {
  await browser.close();
  await server.close();
}
