import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';

fs.mkdirSync('test-results', { recursive: true });

const server = Fastify();
await server.register(staticFiles, { root: path.resolve(process.env.PAPILOT_WEB_DIST || 'dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const baseUrl = `http://127.0.0.1:${server.server.address().port}`;
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });

const now = Date.now();
const min = 60_000;
const runtime = { connected: true, authenticated: true, installed: true, models: [] };

const makeTask = (id, overrides = {}) => ({
  id,
  projectId: 'paper',
  agent: 'codex',
  name: id,
  title: id,
  instructions: 'Review the paper.',
  worktree: '/tmp/paper',
  threadId: id,
  turnId: null,
  status: 'reviewing',
  createdAt: now - 30 * min,
  updatedAt: now - 10 * min,
  review: { state: 'ready', round: 1, counts: { pending: 0, accepted: 0, rejected: 0, commented: 0 } },
  ...overrides,
});

const errors = [];

async function setupFixture(options = {}) {
  const { extraTasks = 0, bumpRenameTimestamp = false, ...contextOptions } = options;
  const context = await browser.newContext({
    locale: 'en-US',
    viewport: { width: 1200, height: 780 },
    ...contextOptions,
  });
  await context.addInitScript(() => {
    localStorage.setItem('papilot:project', 'paper');
    localStorage.setItem('papilot:task', 't-top');
  });
  const page = await context.newPage();
  page.on('pageerror', err => errors.push(err.message));

  const tasks = [
    ...Array.from({ length: extraTasks }, (_, i) => makeTask(`t-extra-${i + 1}`, {
      agent: 'codex',
      title: `Extra background task ${i + 1}`,
      updatedAt: now - (40 + i) * min,
    })),
    makeTask('t-older', {
      agent: 'claude',
      title: 'Check theorem 4 boundary assumptions',
      updatedAt: now - 12 * min,
    }),
    makeTask('t-notes', {
      agent: 'antigravity',
      title: 'Tighten introduction claims and experimental ablations for camera-ready',
      updatedAt: now - 8 * min,
      review: { state: 'ready', round: 1, counts: { pending: 2, accepted: 0, rejected: 0, commented: 0 } },
    }),
    makeTask('t-pointerdown', {
      agent: 'kimi',
      title: 'Audit appendix table formatting',
      updatedAt: now - 5 * min,
    }),
    makeTask('t-top', {
      agent: 'papilot',
      title: 'Polish abstract and contribution summary',
      updatedAt: now - 2 * min,
    }),
  ];

  const snapshot = {
    version: 'test',
    csrf: 'fixture',
    projects: [{ id: 'paper', name: 'Attention Mechanics', path: '/tmp/paper' }],
    tasks,
    pinnedTaskIds: [],
    requests: [],
    runtime,
    runtimes: { papilot: runtime, claude: runtime, codex: runtime, antigravity: runtime, kimi: runtime },
  };

  const log = {
    items: [],
    noteResults: [],
    renames: [],
    pins: [],
    archives: [],
    forbidden: [],
  };

  const itemsByTask = {
    't-top': {
      revision: 'rev-top-1',
      items: [{ id: 'm-top-1', taskId: 't-top', type: 'assistant', text: 'Abstract tightened.', createdAt: now - 2 * min }],
    },
    't-notes': {
      revision: 'rev-notes-1',
      items: [
        {
          id: 'm-notes-u1',
          taskId: 't-notes',
          type: 'user',
          text: 'Address PDF notes',
          createdAt: now - 9 * min,
          meta: { notes: [{ id: 'note-1', where: 'Page 1', quote: 'Theorem 1', comment: 'Clarify bound' }] },
        },
        { id: 'm-notes-a1', taskId: 't-notes', type: 'assistant', text: 'Prefetched notes response ready.', createdAt: now - 8 * min },
      ],
    },
    't-pointerdown': {
      revision: 'rev-pd-1',
      items: [{ id: 'm-pd-1', taskId: 't-pointerdown', type: 'assistant', text: 'Appendix table verified.', createdAt: now - 5 * min }],
    },
    't-older': {
      revision: 'rev-old-1',
      items: [{ id: 'm-old-1', taskId: 't-older', type: 'assistant', text: 'Theorem 4 checked.', createdAt: now - 12 * min }],
    },
  };
  for (let i = 1; i <= extraTasks; i++) {
    const id = `t-extra-${i}`;
    itemsByTask[id] = {
      revision: `rev-extra-${i}`,
      items: [{ id: `m-extra-${i}`, taskId: id, type: 'assistant', text: `Extra reply ${i}.`, createdAt: now - (40 + i) * min }],
    };
  }

  const holds = {
    archive: null,
    items: new Map(),
  };

  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    const pathname = url.pathname;
    const json = data => route.fulfill({ json: data });

    if (pathname === '/api/runtime/requirements') return json(readyRequirements);
    if (pathname === '/api/state') return json(snapshot);
    if (pathname === '/api/diagnostics') return json({ checks: [], ok: true });
    if (pathname.startsWith('/api/writer/')) return json({ providers: [], logins: [] });
    if (pathname === '/api/quick-model') return json({ model: null });
    if (pathname === '/api/updates') return json({ currentVersion: 'test', phase: 'idle', canUpdate: false });
    if (pathname === '/api/note-alternatives') return json({ noteAlternatives: true, noteAlternativeRange: 'few' });
    if (pathname === '/api/indirect-changes') return json({ indirectChanges: false });
    if (pathname.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (pathname.endsWith('/files')) return json({ document: null, files: [] });
    if (pathname.endsWith('/skills')) return json({ skills: [] });
    if (pathname.endsWith('/git')) return json({ files: [], branch: 'main' });
    if (pathname.endsWith('/manuscript')) return json({ git: { files: [] }, annotations: [], build: { status: 'ready', current: true } });

    const itemsMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/items$/);
    if (itemsMatch) {
      const id = decodeURIComponent(itemsMatch[1]);
      const since = url.searchParams.get('since') || '';
      log.items.push({ id, since, at: Date.now() });
      const hold = holds.items.get(id);
      if (hold) {
        if (hold.once) holds.items.delete(id);
        if (hold.delayMs) await new Promise(r => setTimeout(r, hold.delayMs));
        if (hold.promise) await hold.promise;
      }
      const entry = itemsByTask[id] || { revision: 'rev-0', items: [] };
      if (since && since === entry.revision) {
        return json({ items: [], revision: entry.revision, partial: true });
      }
      return json(entry);
    }

    const notesMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/note-results$/);
    if (notesMatch) {
      const id = decodeURIComponent(notesMatch[1]);
      log.noteResults.push({ id, at: Date.now() });
      return json({
        notes: id === 't-notes'
          ? [{ key: 'note-1', itemId: 'm-notes-u1', index: 0, round: 1, state: 'waiting', note: { id: 'note-1', where: 'Page 1', quote: 'Theorem 1', comment: 'Clarify bound' }, changes: [] }]
          : [],
      });
    }

    const renameMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/rename$/);
    if (renameMatch) {
      const id = decodeURIComponent(renameMatch[1]);
      const body = route.request().postDataJSON();
      log.renames.push({ id, title: body.title });
      const task = snapshot.tasks.find(t => t.id === id);
      if (task) {
        task.title = body.title;
        if (bumpRenameTimestamp) task.updatedAt = Date.now() + 20_000;
      }
      return json(task || {});
    }

    const pinMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/pin$/);
    if (pinMatch) {
      const id = decodeURIComponent(pinMatch[1]);
      const body = route.request().postDataJSON();
      log.pins.push({ id, pinned: body.pinned });
      if (body.pinned) {
        if (!snapshot.pinnedTaskIds.includes(id)) snapshot.pinnedTaskIds.push(id);
      } else {
        snapshot.pinnedTaskIds = snapshot.pinnedTaskIds.filter(x => x !== id);
      }
      return json({ pinned: body.pinned });
    }

    const archiveMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/archive$/);
    if (archiveMatch) {
      const id = decodeURIComponent(archiveMatch[1]);
      const body = route.request().postDataJSON();
      log.archives.push({ id, archived: body.archived });
      if (holds.archive) {
        const pending = holds.archive;
        holds.archive = null;
        await pending;
      }
      const task = snapshot.tasks.find(t => t.id === id);
      if (task) task.archivedAt = body.archived ? Date.now() : undefined;
      return json(task || {});
    }

    if (pathname.includes('/pdf') || pathname.includes('/publish') || pathname.includes('/compile')) {
      log.forbidden.push(pathname);
      return route.fulfill({ status: 404, json: { error: 'Not found' } });
    }

    return json({});
  });

  await page.goto(baseUrl);
  await expect(page.locator('.task-row')).toHaveCount(tasks.length);
  await expect(page.locator('[data-task="t-top"]')).toHaveClass(/\bactive\b/);
  return { context, page, snapshot, log, holds };
}

try {
  // 1. Core Triage Suite (Desktop Light): Prefetch, Shift Guard (click + dblclick + open menu + rename), IME Rename, Undo (hover + focus real-clock pause + async nav races)
  const f = await setupFixture({ colorScheme: 'light', bumpRenameTimestamp: true });
  const { page, snapshot, log, holds } = f;

  // Zero chrome at rest
  await expect(page.locator('.sidebar-undo-notice')).toHaveCount(0);

  // --- Feature 4: Pointer-intent prefetch ---
  log.forbidden.length = 0;
  const notesRow = page.locator('[data-task="t-notes"]');
  const notesBox = await notesRow.boundingBox();
  assert.ok(notesBox);
  await page.mouse.move(notesBox.x + notesBox.width / 2, notesBox.y + notesBox.height / 2);
  await page.waitForTimeout(30);
  await page.mouse.move(600, 300);
  await page.waitForTimeout(180);
  assert.equal(log.items.filter(entry => entry.id === 't-notes').length, 0, 'quick hover graze (<150ms) should not prefetch');

  // Sustained hover (>150ms) prefetches timeline AND lightweight note-results, without touching PDF/compile or visit watermark
  await notesRow.hover();
  await expect.poll(() => log.items.filter(entry => entry.id === 't-notes').length).toBe(1);
  await expect.poll(() => log.noteResults.filter(entry => entry.id === 't-notes').length).toBe(1);
  assert.deepEqual(log.forbidden, [], 'prefetch must never touch /pdf, /publish, or /compile');
  const watermarkBeforeClick = await page.evaluate(() => localStorage.getItem('papilot:visit:t-notes'));
  assert.equal(watermarkBeforeClick, null, 'prefetch must never advance visit watermark');

  // Clicking the prefetched task renders immediately from cache and reuses cached note-results without duplicate fetch
  await notesRow.locator('.task-link').click();
  await expect(page.locator('[data-task="t-notes"]')).toHaveClass(/\bactive\b/);
  await page.waitForTimeout(150);
  assert.equal(log.noteResults.filter(entry => entry.id === 't-notes').length, 1, 'clicking prefetched task reuses prefetched note-results');

  // Select-then-leave regression (Finding 5): clicking a slow-loading task and immediately moving pointer off
  // MUST NOT abort its promoted foreground request after 1s or trigger a duplicate /items fetch!
  const pdFullItemsBefore = log.items.filter(entry => entry.id === 't-pointerdown' && !entry.since).length;
  holds.items.set('t-pointerdown', { delayMs: 1200, once: true });
  await page.locator('[data-task="t-pointerdown"] .task-link').click();
  await page.mouse.move(700, 400);
  await expect(page.locator('[data-task="t-pointerdown"]')).toHaveClass(/\bactive\b/);
  await expect(page.getByText('Appendix table verified.')).toBeVisible({ timeout: 5000 });
  assert.equal(log.items.filter(entry => entry.id === 't-pointerdown' && !entry.since).length, pdFullItemsBefore + 1, 'select-then-leave must keep promoted request alive with zero duplicate full fetch');
  assert.equal(log.noteResults.filter(entry => entry.id === 't-pointerdown').length, 0, 'task without notes must not fetch note-results');

  // Return to t-top for shift guard tests
  await page.locator('[data-task="t-top"] .task-link').click();
  await expect(page.locator('[data-task="t-top"]')).toHaveClass(/\bactive\b/);
  await page.mouse.move(600, 300);

  // --- Feature 1: Sidebar Shift Guard ---
  const topSlotBefore = await page.locator('.task-row').first().boundingBox();
  assert.ok(topSlotBefore);
  snapshot.tasks.find(t => t.id === 't-older').updatedAt = Date.now() + 5000;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('.task-row').first()).toHaveAttribute('data-task', 't-older');
  await expect(page.locator('.task-list')).toHaveAttribute('data-shift-guarded', 'true');

  // Immediate pointer click AND dblclick at the shifted top slot must both be blocked (neither switches nor opens Rename!)
  await page.mouse.dblclick(topSlotBefore.x + topSlotBefore.width / 2, topSlotBefore.y + topSlotBefore.height / 2);
  await expect(page.locator('[data-task="t-top"]')).toHaveClass(/\bactive\b/);
  await expect(page.locator('[data-task="t-older"]')).not.toHaveClass(/\bactive\b/);
  await expect(page.locator('.task-rename input')).toHaveCount(0);

  // Keyboard activation must NEVER be blocked even during the shift guard window
  await page.locator('[data-task="t-older"] .task-link').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-task="t-older"]')).toHaveClass(/\bactive\b/);

  // Wait for 500ms guard to clear, then test open-menu Archive during a background reorder (Finding 3):
  // Open the top row's (t-older) menu so its popover sits over the lower rows, then swap two lower rows
  // beneath it so the shift guard activates at the exact coordinates of the open menu!
  await expect(page.locator('.task-list')).not.toHaveAttribute('data-shift-guarded', 'true');
  await page.locator('[data-task="t-top"] .task-link').click();
  await expect(page.locator('[data-task="t-top"]')).toHaveClass(/\bactive\b/);
  await page.getByRole('button', { name: 'Task actions for Check theorem 4 boundary assumptions', exact: true }).click();
  const archiveMenuItem = page.getByRole('menuitem', { name: 'Archive task', exact: true });
  await expect(archiveMenuItem).toBeVisible();
  // Swap t-notes above t-top and t-pointerdown (below t-older so t-older stays mounted and its menu stays open)
  const olderAt = snapshot.tasks.find(t => t.id === 't-older').updatedAt;
  snapshot.tasks.find(t => t.id === 't-notes').updatedAt = olderAt - 1000;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('.task-row').nth(1)).toHaveAttribute('data-task', 't-notes');
  await expect(page.locator('.task-list')).toHaveAttribute('data-shift-guarded', 'true');
  // Clicking Archive inside the already-open menu MUST still succeed!
  await archiveMenuItem.click();
  await expect(page.locator('[data-task="t-older"]')).toHaveCount(0);
  // Restore t-older via Undo so we keep our 4 tasks
  await page.locator('.sidebar-undo-button').click();
  await expect(page.locator('[data-task="t-older"]')).toHaveCount(1);

  // User-initiated Pin reorder must NOT activate the shift guard
  await expect(page.locator('.task-list')).not.toHaveAttribute('data-shift-guarded', 'true');
  await page.locator('[data-task="t-pointerdown"] .task-title').hover();
  await page.locator('[data-task="t-pointerdown"] .task-pin').click();
  await expect(page.locator('.task-row').first()).toHaveAttribute('data-task', 't-pointerdown');
  await expect(page.locator('.task-list')).not.toHaveAttribute('data-shift-guarded', 'true');

  // --- Feature 2: IME-safe inline task rename + user-initiated rename reorder suppression (Finding 4) ---
  const renameTarget = page.locator('[data-task="t-top"]');
  await renameTarget.locator('.task-link').dblclick();
  const renameInput = renameTarget.locator('.task-rename input');
  await expect(renameInput).toBeVisible();

  await renameInput.evaluate(el => {
    el.value = '日本語タイトル';
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, isComposing: true, bubbles: true, cancelable: true }));
  });
  await expect(renameInput).toBeVisible();
  assert.equal(log.renames.length, 0, 'IME Enter during composition must not submit rename');

  await renameInput.evaluate(el => {
    el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
  });
  await renameInput.press('Enter');
  await expect(renameInput).toHaveCount(0);
  await expect(renameTarget.locator('.task-title')).toHaveText('日本語タイトル');
  // Because bumpRenameTimestamp=true moved t-top above unpinned rows, verify rename did NOT activate shift guard!
  await expect(page.locator('.task-list')).not.toHaveAttribute('data-shift-guarded', 'true');
  await page.waitForTimeout(100);
  assert.equal(log.renames.length, 1, 'Enter should commit exactly once');
  await expect(renameTarget.locator('.task-link')).toBeFocused();

  // Escape cancels cleanly without committing on subsequent blur
  await renameTarget.locator('.task-link').dblclick();
  await expect(renameInput).toBeVisible();
  await renameInput.fill('Should never save');
  await renameInput.press('Escape');
  await expect(renameInput).toHaveCount(0);
  await page.waitForTimeout(100);
  assert.equal(log.renames.length, 1, 'Escape must not commit cancelled edit on blur');
  await expect(renameTarget.locator('.task-title')).toHaveText('日本語タイトル');

  // Normal blur commits ONCE
  await renameTarget.locator('.task-link').dblclick();
  await expect(renameInput).toBeVisible();
  await renameInput.fill('Final polished title');
  await page.locator('.task-search input').click();
  await expect(renameInput).toHaveCount(0);
  await expect(renameTarget.locator('.task-title')).toHaveText('Final polished title');
  assert.equal(log.renames.length, 2, 'normal blur should commit exactly once');

  // --- Feature 3: Archive in-place 5-second Undo notice + async navigation races (Finding 2) + real-clock pause (Finding 8) ---
  await page.getByRole('button', { name: 'Task actions for Final polished title', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Archive task', exact: true }).click();
  await expect(page.locator('[data-task="t-top"]')).toHaveCount(0);

  const undoNotice = page.locator('.sidebar-undo-notice');
  await expect(undoNotice).toBeVisible();
  await expect(undoNotice).toHaveAttribute('role', 'status');
  await expect(undoNotice).toHaveAttribute('aria-live', 'polite');
  const focusInsideUndo = await page.evaluate(() => Boolean(document.activeElement?.closest('.sidebar-undo-notice')));
  assert.equal(focusInsideUndo, false, 'appearing undo notice must not steal focus');

  const sidebarBox = await page.locator('.sidebar').boundingBox();
  const undoBtnBox = await undoNotice.locator('.sidebar-undo-button').boundingBox();
  const dismissBtnBox = await undoNotice.locator('.sidebar-undo-dismiss').boundingBox();
  assert.ok(sidebarBox && undoBtnBox && dismissBtnBox);
  assert.ok(undoBtnBox.height >= 24 && dismissBtnBox.width >= 24 && dismissBtnBox.height >= 24, 'buttons meet >= 24px target size');
  assert.ok(undoBtnBox.x + undoBtnBox.width <= sidebarBox.x + sidebarBox.width + 1, 'Undo button must not clip past sidebar right edge');
  assert.ok(dismissBtnBox.x + dismissBtnBox.width <= sidebarBox.x + sidebarBox.width + 1, 'Dismiss button must not clip past sidebar right edge');

  await page.locator('.sidebar').screenshot({ animations: 'disabled', path: 'test-results/sidebar-triage-undo-light.png' });

  // Finding 8: Real clock assertion — hovering pauses dismissal past the full 5000ms window!
  await undoNotice.hover();
  await expect(undoNotice).toHaveAttribute('data-paused', 'true');
  await page.waitForTimeout(5200);
  await expect(undoNotice).toBeVisible();

  // Click Undo without navigating away: restores task AND restores previous selection!
  await undoNotice.locator('.sidebar-undo-button').click();
  await expect(undoNotice).toHaveCount(0);
  await expect(page.locator('[data-task="t-top"]')).toHaveClass(/\bactive\b/);

  // Finding 2a: Switching to Task B while Archive A is pending must NOT clear Task B when Archive A completes!
  let releaseArchive;
  holds.archive = new Promise(resolve => { releaseArchive = resolve; });
  await page.getByRole('button', { name: 'Task actions for Final polished title', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Archive task', exact: true }).click();
  await page.locator('[data-task="t-notes"] .task-link').click();
  await expect(page.locator('[data-task="t-notes"]')).toHaveClass(/\bactive\b/);
  releaseArchive();
  await expect(undoNotice).toBeVisible();
  await expect(page.locator('[data-task="t-notes"]')).toHaveClass(/\bactive\b/, 'completing archive A must not clear newly selected task B');
  // Clicking Undo now restores A to sidebar WITHOUT ripping user away from B
  await undoNotice.locator('.sidebar-undo-button').click();
  await expect(undoNotice).toHaveCount(0);
  await expect(page.locator('[data-task="t-top"]')).toHaveCount(1);
  await expect(page.locator('[data-task="t-notes"]')).toHaveClass(/\bactive\b/);

  // Finding 2b: Switching to Task B while Undo A is pending must NOT restore A over B or steal focus!
  await page.locator('[data-task="t-top"] .task-link').click();
  await expect(page.locator('[data-task="t-top"]')).toHaveClass(/\bactive\b/);
  await page.getByRole('button', { name: 'Task actions for Final polished title', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Archive task', exact: true }).click();
  await expect(undoNotice).toBeVisible();
  let releaseUndo;
  holds.archive = new Promise(resolve => { releaseUndo = resolve; });
  await undoNotice.locator('.sidebar-undo-button').click();
  await page.locator('[data-task="t-notes"] .task-link').click();
  await expect(page.locator('[data-task="t-notes"]')).toHaveClass(/\bactive\b/);
  releaseUndo();
  await expect(undoNotice).toHaveCount(0);
  await expect(page.locator('[data-task="t-top"]')).toHaveCount(1);
  await expect(page.locator('[data-task="t-notes"]')).toHaveClass(/\bactive\b/, 'pending Undo A must not overwrite newly selected task B');

  // Permanent delete still opens confirmation dialog
  await page.getByRole('button', { name: 'Task actions for Final polished title', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Delete task…', exact: true }).click();
  await expect(page.getByRole('dialog', { name: /^Delete task/ })).toBeVisible();
  await page.keyboard.press('Escape');

  // Finding 8: Real clock assertion — keyboard focus inside Undo notice (with pointer away) pauses past 5000ms, then blurring auto-dismisses!
  await page.getByRole('button', { name: 'Task actions for Final polished title', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Archive task', exact: true }).click();
  await expect(undoNotice).toBeVisible();
  await page.mouse.move(600, 300);
  await undoNotice.locator('.sidebar-undo-button').focus();
  await expect(undoNotice).toHaveAttribute('data-paused', 'true');
  await page.waitForTimeout(5200);
  await expect(undoNotice).toBeVisible();
  // Blur focus -> timer resumes and auto-dismisses
  await page.locator('.task-search input').focus();
  await expect(undoNotice).toHaveCount(0, { timeout: 7500 });

  // Offline prefetch safety: going offline fires zero prefetch requests and zero error toasts
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false });
    window.dispatchEvent(new Event('offline'));
  });
  const itemsBeforeOffline = log.items.length;
  await page.locator('[data-task="t-older"]').hover();
  await page.waitForTimeout(220);
  assert.equal(log.items.length, itemsBeforeOffline, 'offline state must not fire prefetch requests');
  await expect(page.locator('.toast')).toHaveCount(0);

  await f.context.close();

  // 2. Blocker (Finding 1) & Scroll + Offscreen Reorder (Finding 4) live regression with 12 tasks
  const tall = await setupFixture({ colorScheme: 'light', extraTasks: 9, viewport: { width: 1200, height: 520 } });
  await expect(tall.page.getByText('Abstract tightened.')).toBeVisible();

  // Finding 1: Delay active task's incremental ?since= response while prefetching 8 other tasks -> conversation must NOT go blank!
  let releaseDelayedTop;
  tall.holds.items.set('t-top', {
    once: true,
    promise: new Promise(resolve => { releaseDelayedTop = resolve; }),
  });
  // Trigger a refresh of the active task's incremental timeline
  await tall.page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect.poll(() => tall.log.items.filter(e => e.id === 't-top' && e.since === 'rev-top-1').length).toBeGreaterThanOrEqual(1);

  // Speculatively prefetch 8 other tasks while t-top's incremental request is held
  for (let i = 1; i <= 8; i++) {
    const id = `t-extra-${i}`;
    await tall.page.locator(`[data-task="${id}"]`).scrollIntoViewIfNeeded();
    await tall.page.locator(`[data-task="${id}"] .task-link`).dispatchEvent('pointerdown', { pointerType: 'mouse', button: 0 });
    await expect.poll(() => tall.log.items.some(e => e.id === id)).toBe(true);
  }
  // Release delayed empty partial response for t-top -> conversation MUST stay visible!
  releaseDelayedTop();
  await tall.page.waitForTimeout(200);
  await expect(tall.page.getByText('Abstract tightened.')).toBeVisible();

  // Finding 4: Scroll down so top rows are offscreen, reorder two offscreen top rows, and click a stationary visible row -> MUST NOT be blocked!
  const list = tall.page.locator('.task-list');
  await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await tall.page.waitForTimeout(60);
  // Swap two offscreen top rows (t-top and t-pointerdown) while scrolled to bottom
  tall.snapshot.tasks.find(t => t.id === 't-pointerdown').updatedAt = Date.now() + 30_000;
  await tall.page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(tall.page.locator('.task-row').first()).toHaveAttribute('data-task', 't-pointerdown');
  await expect(list).not.toHaveAttribute('data-shift-guarded', 'true');
  // Clicking a stationary visible bottom row succeeds immediately!
  await tall.page.locator('[data-task="t-extra-9"] .task-link').click();
  await expect(tall.page.locator('[data-task="t-extra-9"]')).toHaveClass(/\bactive\b/);
  await tall.context.close();

  // 3. Desktop Dark OLED screenshot with Undo notice (long title truncation check)
  const dark = await setupFixture({ colorScheme: 'dark' });
  await dark.page.getByRole('button', { name: /Task actions for Tighten introduction/ }).click();
  await dark.page.getByRole('menuitem', { name: 'Archive task', exact: true }).click();
  await expect(dark.page.locator('.sidebar-undo-notice')).toBeVisible();
  await dark.page.mouse.move(600, 300);
  await dark.page.locator('.sidebar').screenshot({ animations: 'disabled', path: 'test-results/sidebar-triage-undo-dark.png' });
  await dark.context.close();

  // 4. Narrow Mobile (390px) touch drawer screenshot with Undo notice
  const mobile = await setupFixture({
    colorScheme: 'dark',
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  await mobile.page.getByRole('button', { name: 'Show task list' }).tap();
  await expect(mobile.page.locator('.task-row')).toHaveCount(4);
  await expect.poll(async () => Math.round((await mobile.page.locator('.sidebar').boundingBox())?.x ?? -1)).toBe(0);
  await mobile.page.getByRole('button', { name: /Task actions for Tighten introduction/ }).tap();
  await mobile.page.getByRole('menuitem', { name: 'Archive task', exact: true }).tap();
  const mobileNotice = mobile.page.locator('.sidebar-undo-notice');
  await expect(mobileNotice).toBeVisible();
  const mSidebar = await mobile.page.locator('.sidebar').boundingBox();
  const mUndo = await mobileNotice.locator('.sidebar-undo-button').boundingBox();
  const mDismiss = await mobileNotice.locator('.sidebar-undo-dismiss').boundingBox();
  assert.ok(mSidebar && mUndo && mDismiss);
  assert.ok(mUndo.height >= 36 && mDismiss.width >= 36 && mDismiss.height >= 36, 'mobile undo buttons >= 36px touch target');
  assert.ok(mUndo.x + mUndo.width <= mSidebar.x + mSidebar.width + 1, 'mobile Undo button unclipped');
  assert.ok(mDismiss.x + mDismiss.width <= mSidebar.x + mSidebar.width + 1, 'mobile Dismiss button unclipped');
  await mobile.page.screenshot({ animations: 'disabled', path: 'test-results/sidebar-triage-undo-mobile.png' });
  await mobile.context.close();

  // 5. German (longest Undo label "Rückgängig") at 240px desktop sidebar width
  const de = await setupFixture({ colorScheme: 'light' });
  await de.page.evaluate(() => localStorage.setItem('papilot:language', 'de'));
  await de.page.reload();
  await expect(de.page.locator('.task-row')).toHaveCount(4);
  await de.page.locator('[data-task="t-notes"] .more-button').click();
  await de.page.getByRole('menuitem', { name: 'Aufgabe archivieren', exact: true }).click();
  const deNotice = de.page.locator('.sidebar-undo-notice');
  await expect(deNotice).toBeVisible();
  const deSidebar = await de.page.locator('.sidebar').boundingBox();
  const deUndo = await deNotice.locator('.sidebar-undo-button').boundingBox();
  const deDismiss = await deNotice.locator('.sidebar-undo-dismiss').boundingBox();
  assert.ok(deSidebar && deUndo && deDismiss);
  assert.ok(deUndo.x + deUndo.width <= deSidebar.x + deSidebar.width + 1, 'German Rückgängig button must not clip past 240px sidebar');
  assert.ok(deDismiss.x + deDismiss.width <= deSidebar.x + deSidebar.width + 1, 'German Dismiss button must not clip past 240px sidebar');
  await de.page.mouse.move(600, 300);
  await de.page.locator('.sidebar').screenshot({ animations: 'disabled', path: 'test-results/sidebar-triage-undo-de.png' });
  await de.context.close();

  assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join('; ')}`);
  console.log('PASS: Sidebar triage polish verified (shift guard, dblclick/open-menu/scroll-offscreen/rename, IME rename, 5s pausable Undo + async nav races, prefetch + eviction safety + select-then-leave, light/dark/mobile/de).');
} catch (err) {
  if (errors.length) console.error('Page errors:', errors);
  throw err;
} finally {
  await browser.close();
  await server.close();
}
