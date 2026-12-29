import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';

fs.mkdirSync('test-results', { recursive: true });

const now = Date.now();
const project = { id: 'paper-1', name: 'Attention Paper', path: '/tmp/paper-1', createdAt: now - 3_600_000 };

const diffText = [
  '@@ -12,4 +12,6 @@',
  ' \\section{Introduction}',
  '-We analyze standard attention scaling in long contexts.',
  '+We introduce calibrated attention scaling ($\\alpha_t$) for long contexts.',
  '+Throughout Section 2, $\\alpha_t$ denotes the per-layer calibration factor.',
  ' Our experiments confirm consistent gains across benchmarks.',
].join('\n');

const diffChanges = [
  {
    path: 'sections/intro.tex',
    added: 2,
    removed: 1,
    places: [{ sections: [{ number: '1', title: 'Introduction' }], lines: '12–17', added: 2, removed: 1 }],
    diff: diffText,
  },
];

function makeInitialState() {
  const baseReview = { state: 'done', round: 1, counts: { accepted: 2, rejected: 0, pending: 0 }, unsent: 0, comments: 0, files: [] };
  const tasks = [
    {
      id: 'task-a',
      projectId: project.id,
      name: 'polish-intro',
      title: 'Polish Intro',
      instructions: 'Clarify notation in the introduction.',
      worktree: '/tmp/paper-1/.wt/polish-intro',
      threadId: 'th-a',
      turnId: null,
      agent: 'codex',
      model: 'gpt-5',
      effort: null,
      status: 'reviewing',
      createdAt: now - 300_000,
      updatedAt: now - 10_000,
      feedbackCursor: 0,
      error: null,
      deferred: true,
      delivery: { mode: 'workspace', accepted: 'rev-a-accepted', from: 'rev-base', pending: false },
      review: baseReview,
    },
    {
      id: 'task-c',
      projectId: project.id,
      name: 'tighten-claims',
      title: 'Tighten intro claims',
      instructions: 'Tighten contribution claims in the introduction.',
      worktree: '/tmp/paper-1/.wt/tighten-claims',
      threadId: 'th-c',
      turnId: null,
      agent: 'codex',
      model: 'gpt-5',
      effort: null,
      status: 'reviewing',
      createdAt: now - 240_000,
      updatedAt: now - 30_000,
      feedbackCursor: 0,
      error: null,
      deferred: true,
      review: { state: 'editing', round: null, counts: { accepted: 0, rejected: 0, pending: 0 }, unsent: 0, comments: 0, files: ['sections/intro.tex'] },
    },
    {
      id: 'task-b',
      projectId: project.id,
      name: 'revise-method',
      title: 'Revise method section',
      instructions: 'Expand the theoretical derivation in Method.',
      worktree: '/tmp/paper-1/.wt/revise-method',
      threadId: 'th-b',
      turnId: null,
      agent: 'codex',
      model: 'gpt-5',
      effort: null,
      status: 'reviewing',
      createdAt: now - 200_000,
      updatedAt: now - 20_000,
      feedbackCursor: 0,
      error: null,
      deferred: true,
      pendingManuscriptSync: null,
      review: { state: 'editing', round: null, counts: { accepted: 0, rejected: 0, pending: 0 }, unsent: 0, comments: 0, files: ['sections/method.tex'] },
    },
  ];
  const items = new Map([
    ['task-a', [
      { id: 'a-1', taskId: 'task-a', type: 'user', text: 'Clarify notation in the introduction.', createdAt: now - 280_000 },
      { id: 'a-2', taskId: 'task-a', type: 'assistant', text: 'Introduced the calibration factor $\\alpha_t$ in Section 1.', createdAt: now - 250_000, status: 'completed' },
    ]],
    ['task-c', [
      { id: 'c-1', taskId: 'task-c', type: 'user', text: 'Tighten contribution claims in the introduction.', createdAt: now - 220_000 },
      { id: 'c-2', taskId: 'task-c', type: 'assistant', text: 'Ready to adjust claims once notation is settled.', createdAt: now - 210_000, status: 'completed' },
    ]],
    ['task-b', [
      { id: 'b-1', taskId: 'task-b', type: 'user', text: 'Expand the theoretical derivation in Method.', createdAt: now - 190_000 },
      { id: 'b-2', taskId: 'task-b', type: 'assistant', text: 'Drafted the derivation in sections/method.tex using the prior scaling symbol.', createdAt: now - 150_000, status: 'completed' },
    ]],
  ]);
  const aheadTasks = new Set(['task-b', 'task-c']);
  return {
    tasks,
    items,
    aheadTasks,
    supportsTaskSync: true,
    manuscriptRevision: 0,
    tree: 'tree-v1',
    places: ['Introduction'],
    failNextSyncError: '',
    conflictNextSyncFiles: null,
    rejectNotification: false,
    replaceBeforeDismiss: false,
    previewFailure: undefined,
    longFilename: '',
    added: 2,
  };
}

let state = makeInitialState();
const runtime = { connected: true, authenticated: true, account: 'author@example.com', error: null, models: [{ id: 'gpt-5', name: 'GPT-5', isDefault: true, efforts: [], defaultEffort: null }] };

const server = Fastify();
await server.register(staticFiles, { root: path.resolve(process.env.PAPILOT_WEB_DIST || 'dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const baseUrl = `http://127.0.0.1:${server.server.address().port}`;

async function clickSyncMenuAction(page, banner, label) {
  const trigger = banner.getByRole('button', { name: 'Sync options', exact: true });
  await trigger.click();
  const menu = page.locator('.action-menu.task-sync-menu:popover-open');
  await expect(menu).toBeVisible();
  await menu.getByRole('menuitem', { name: label, exact: true }).click();
}

async function placeChat(page, position) {
  await page.locator('.panel-group:has(#conversation-panel)').getByRole('button', { name: /^Panel position/ }).click();
  await page.getByRole('menuitemradio', { name: position, exact: true }).click();
  if (position === 'Fill the window') await expect(page.locator('.panel-layout')).toHaveAttribute('data-filled');
  else await expect(page.locator('.panel-layout')).not.toHaveAttribute('data-filled');
}

function makeUpdateSummary(taskId) {
  if (!state.aheadTasks.has(taskId)) {
    return { ahead: false, base: 'rev-synced', files: [], added: 0, removed: 0 };
  }
  const file = state.longFilename || 'sections/intro.tex';
  const added = state.added ?? 2;
  return {
    ahead: true,
    base: 'rev-base',
    tree: state.tree,
    files: [file],
    added,
    removed: 1,
    ...(state.places?.length ? { places: state.places } : {}),
    sources: [{ taskId: 'task-a', title: 'Polish Intro' }],
  };
}

function performSync(taskId, mode, note) {
  state.aheadTasks.delete(taskId);
  const task = state.tasks.find(t => t.id === taskId);
  const ts = Date.now();
  const file = state.longFilename || 'sections/intro.tex';
  const syncMeta = {
    mode,
    sourceTaskId: 'task-a',
    sourceTitle: 'Polish Intro',
    sources: [{ taskId: 'task-a', title: 'Polish Intro' }],
    files: [file],
    added: 2,
    removed: 1,
    places: ['Introduction'],
    ...(note ? { note } : {}),
    ...(mode === 'context' ? { pendingContext: true } : {}),
  };
  const itemId = `sync:${taskId}:${ts}`;
  const list = state.items.get(taskId) || [];
  list.push({
    id: itemId,
    taskId,
    type: 'sync',
    text: 'Polish Intro',
    createdAt: ts,
    changes: diffChanges.map(c => ({ ...c, path: file })),
    meta: { manuscriptSync: syncMeta },
  });
  if (mode === 'notify') {
    list.push({
      id: `notify-user:${taskId}:${ts}`,
      taskId,
      type: 'user',
      text: note || '',
      createdAt: ts + 1,
      meta: { manuscriptSync: syncMeta },
    });
  }
  state.items.set(taskId, list);
  if (task) {
    task.lastSyncedAt = ts;
    task.updatedAt = ts;
    task.pendingManuscriptSync = mode === 'context'
      ? {
          id: itemId,
          retryNotification: task.pendingManuscriptSync?.notifyPending ? task.pendingManuscriptSync : task.pendingManuscriptSync?.retryNotification,
          syncedAt: ts,
          base: 'rev-base',
          target: 'rev-a-accepted',
          sourceTaskId: 'task-a',
          sourceTitle: 'Polish Intro',
          sources: [{ taskId: 'task-a', title: 'Polish Intro' }],
          files: [file],
          added: 2,
          removed: 1,
          places: ['Introduction'],
          diffSummary: diffText,
        }
      : null;
  }
  return {
    taskId,
    status: 'synced',
    mode,
    files: [file],
    added: 2,
    removed: 1,
    places: ['Introduction'],
    sources: [{ taskId: 'task-a', title: 'Polish Intro' }],
    worktreeUpdated: true,
    notified: mode === 'notify',
    itemId,
  };
}

const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const errors = [];

async function openTaskPage(taskId, { viewport, colorScheme = 'light' }) {
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1280, height: 820 }, colorScheme });
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(theme => {
    localStorage.setItem('papilot:theme', theme);
  }, colorScheme);

  await page.route('**/api/**', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const p = url.pathname;
    const json = data => route.fulfill({ json: data });

    if (p === '/api/runtime/requirements') return json(readyRequirements);
    if (p === '/api/state') {
      return json({
        version: 'test',
        csrf: 'fixture',
        projects: [project],
        tasks: state.tasks,
        supportsTaskSync: state.supportsTaskSync,
        manuscriptRevision: state.manuscriptRevision,
        requests: [],
        runtime,
        runtimes: { codex: runtime },
      });
    }
    if (p.endsWith('/events')) return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (p === '/api/updates') return json({ currentVersion: 'test', phase: 'idle', canUpdate: false });
    if (p === '/api/note-alternatives') return json({ noteAlternatives: false, noteAlternativeRange: 'few' });
    if (p === '/api/indirect-changes') return json({ indirectChanges: false });
    if (p === '/api/quick-notes') return json({ quickNotes: null });
    if (p === '/api/quick-model') return json({ choice: null });
    if (p.endsWith('/files')) return json({ document: null, files: [] });
    if (p.endsWith('/skills')) return json({ skills: [] });
    if (p.endsWith('/git')) return json({ files: [{ path: 'sections/intro.tex', status: 'M', staged: false, unstaged: true }], branch: 'main' });
    if (p.endsWith('/manuscript')) return json({ git: { files: [] }, annotations: [], build: { status: 'building', current: false } });
    if (p.endsWith('/note-results')) return json({ notes: [] });
    if (p.endsWith('/predict')) return json({});

    const itemsMatch = /^\/api\/tasks\/([^/]+)\/items$/.exec(p);
    if (itemsMatch) return json({ items: state.items.get(itemsMatch[1]) || [] });

    const updatesMatch = /^\/api\/tasks\/([^/]+)\/manuscript-updates$/.exec(p);
    if (updatesMatch) {
      assert.equal(url.searchParams.get('diff'), null, 'Pull UI must not fetch raw LaTeX diffs (?diff=1)');
      const task = state.tasks.find(item => item.id === updatesMatch[1]);
      assert.ok(state.supportsTaskSync && task?.worktree && task.worktree !== project.path, `Unexpected sync request ${p}`);
      if (updatesMatch[1] === 'task-b' && state.previewFailure) return route.fulfill(state.previewFailure);
      return json(makeUpdateSummary(updatesMatch[1]));
    }

    const singleSyncMatch = /^\/api\/tasks\/([^/]+)\/sync-manuscript$/.exec(p);
    if (singleSyncMatch && req.method() === 'POST') {
      if (state.conflictNextSyncFiles) {
        const conflicts = state.conflictNextSyncFiles;
        state.conflictNextSyncFiles = null;
        return json({ taskId: singleSyncMatch[1], status: 'conflict', mode: req.postDataJSON().mode, files: conflicts, conflicts });
      }
      if (state.rejectNotification) {
        state.rejectNotification = false;
        assert.equal(req.postDataJSON().mode, 'notify');
        performSync(singleSyncMatch[1], 'context');
        state.tasks.find(task => task.id === singleSyncMatch[1]).pendingManuscriptSync.notifyPending = true;
        return route.fulfill({ status: 409, json: { error: 'Queue unavailable' } });
      }
      if (state.failNextSyncError) {
        const message = state.failNextSyncError;
        state.failNextSyncError = '';
        return route.fulfill({ status: 409, json: { error: message } });
      }
      const body = req.postDataJSON();
      return json(performSync(singleSyncMatch[1], body.mode, body.note));
    }

    const dismissMatch = /^\/api\/tasks\/([^/]+)\/pending-sync$/.exec(p);
    if (dismissMatch && req.method() === 'DELETE') {
      const t = state.tasks.find(item => item.id === dismissMatch[1]);
      if (state.replaceBeforeDismiss) {
        state.replaceBeforeDismiss = false;
        t.pendingManuscriptSync = { ...t.pendingManuscriptSync, id: 'second', notifyPending: true, note: 'Check second edit' };
      }
      const pending = t.pendingManuscriptSync;
      if (url.searchParams.get('revision') === pending.id && url.searchParams.get('notifyPending') === String(Boolean(pending.notifyPending)))
        t.pendingManuscriptSync = pending.retryNotification ?? null;
      return json(t || {});
    }

    throw new Error(`Unexpected fixture request ${req.method()} ${p}`);
  });

  await page.goto(`${baseUrl}/?task=${taskId}`);
  const taskTitle = state.tasks.find(t => t.id === taskId).title;
  await page.locator('.task-list .task-title', { hasText: taskTitle }).first().click();
  await page.setViewportSize(viewport);
  if (viewport.width > 680) await placeChat(page, 'Fill the window');
  else await page.getByRole('button', { name: 'Chat', exact: true }).click();
  return page;
}

try {
  // 1. Ineligible tasks make zero sync requests and render zero banners.
  for (const [supportsTaskSync, worktree] of [[true, project.path], [true, ''], [undefined, '/tmp/isolated']]) {
    state = makeInitialState();
    state.supportsTaskSync = supportsTaskSync;
    state.tasks[0].worktree = worktree;
    const page = await openTaskPage('task-a', { viewport: { width: 1280, height: 820 } });
    await expect(page.locator('#conversation-panel').getByText('Added to the paper', { exact: true })).toBeVisible();
    await expect(page.locator('[data-task-sync-banner], [data-task-sync-push]')).toHaveCount(0);
    await page.close();
  }

  // 2. Task A after Apply has ZERO Push UI — TaskSaved stays completely clean and untouched.
  {
    state = makeInitialState();
    const page = await openTaskPage('task-a', { viewport: { width: 1280, height: 820 }, colorScheme: 'light' });
    await expect(page.locator('.task-saved')).toBeVisible();
    await expect(page.locator('[data-task-sync-push]')).toHaveCount(0);
    await expect(page.locator('[data-task-sync-banner]')).toHaveCount(0);
    await page.locator('#conversation-panel').screenshot({
      animations: 'disabled',
      path: 'test-results/cross-task-sync-task-a-clean.png',
    });
    await page.close();
  }

  // 3. Pull Banner on Task B across Light, Dark (OLED), and Mobile:
  //    - Concise author-friendly summary with section names (no Diff button, no Diff dialog)
  //    - Single Split Button [ Sync | ▾ ] with native ActionMenu popover + Dismiss button (×)
  //    - Dismiss hides banner for the current revision across task switches and resurfaces on new manuscript edits
  //    - Sync -> removable chip (with Notify agent) + expandable timeline item
  for (const [label, viewport, scheme] of [
    ['light', { width: 1280, height: 820 }, 'light'],
    ['dark', { width: 1280, height: 820 }, 'dark'],
    ['mobile', { width: 390, height: 844 }, 'light'],
  ]) {
    state = makeInitialState();
    const page = await openTaskPage('task-b', { viewport, colorScheme: scheme });
    const banner = page.locator('[data-task-sync-banner]');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('Updated from “Polish Intro”');
    await expect(banner).toContainText('+2');
    await expect(banner).toContainText('−1');
    await expect(banner).toContainText('Introduction');
    await expect(banner.locator('[data-sync-action="diff"]')).toHaveCount(0);
    await expect(banner.locator('[data-sync-action="notify"]')).toHaveCount(0);
    await expect(page.locator('dialog[data-task-sync-dialog]')).toHaveCount(0);
    const syncTrigger = banner.getByRole('button', { name: 'Sync options', exact: true });
    await expect(syncTrigger).toBeVisible();
    await expect(syncTrigger).toContainText('Sync');
    await expect(banner.getByRole('button', { name: 'Dismiss' })).toBeVisible();
    const bannerBox = await banner.boundingBox();
    assert.ok(bannerBox && bannerBox.x >= 0 && bannerBox.x + bannerBox.width <= viewport.width,
      `Pull banner overflowed ${label} viewport: ${JSON.stringify(bannerBox)}`);
    await page.locator('#conversation-panel').screenshot({
      animations: 'disabled',
      path: `test-results/cross-task-sync-pull-${label}.png`,
    });

    // Open Sync options dropdown menu and verify both choices + zero viewport clipping.
    await syncTrigger.click();
    const syncMenu = page.locator('.action-menu.task-sync-menu:popover-open');
    await expect(syncMenu).toBeVisible();
    await expect(syncTrigger).toHaveAttribute('aria-expanded', 'true');
    await expect(syncMenu.getByRole('menuitem', { name: 'Sync', exact: true })).toBeVisible();
    await expect(syncMenu.getByRole('menuitem', { name: 'Sync & notify agent', exact: true })).toBeVisible();
    await expect(syncMenu).toContainText('Update files for your next message');
    await expect(syncMenu).toContainText('Update files and ask the agent to check them now');
    const menuBox = await syncMenu.boundingBox();
    assert.ok(menuBox && menuBox.x >= 0 && menuBox.y >= 0
      && menuBox.x + menuBox.width <= viewport.width && menuBox.y + menuBox.height <= viewport.height,
      `Sync menu overflowed ${label} viewport: ${JSON.stringify(menuBox)}`);
    await page.screenshot({
      animations: 'disabled',
      path: `test-results/cross-task-sync-menu-${label}.png`,
    });
    await page.keyboard.press('Escape');
    await expect(syncMenu).toHaveCount(0);
    await expect(syncTrigger).toHaveAttribute('aria-expanded', 'false');

    if (label === 'light') {
      // Dismiss hides the banner for the exact current manuscript revision.
      await banner.getByRole('button', { name: 'Dismiss' }).click();
      await expect(banner).toHaveCount(0);

      // Switching away to Task A and back to Task B keeps the banner hidden for the same revision.
      await page.locator('.task-list .task-title', { hasText: 'Polish Intro' }).first().click();
      await expect(page.locator('.task-saved')).toBeVisible();
      await page.locator('.task-list .task-title', { hasText: 'Revise method section' }).first().click();
      await expect(page.getByText('Drafted the derivation in sections/method.tex')).toBeVisible();
      await expect(banner).toHaveCount(0);

      // Even a refresh with the exact same update fingerprint stays dismissed.
      const sameRefresh = page.waitForResponse(res => res.url().endsWith('/task-b/manuscript-updates'));
      state.manuscriptRevision++;
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await sameRefresh;
      await expect(banner).toHaveCount(0);

      // A newer manuscript edit (new Git tree hash, even with identical +2/-1 counts) resurfaces the banner automatically!
      state.tree = 'tree-v2';
      state.manuscriptRevision++;
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await expect(banner).toBeVisible();
      await expect(banner).toContainText('Updated from “Polish Intro”');
    }

    if (label !== 'mobile') {
      // Choose Sync from the Sync menu: banner disappears, removable chip (with Notify agent) appears in composer, and compact sync event appears in timeline.
      await clickSyncMenuAction(page, banner, 'Sync');
      await expect(banner).toHaveCount(0);
      const chip = page.locator('[data-pending-sync-chip]');
      await expect(chip).toBeVisible();
      await expect(chip).toContainText('Synced from “Polish Intro”');
      const notifyChipBtn = chip.getByRole('button', { name: 'Notify agent', exact: true });
      await expect(notifyChipBtn).toBeVisible();
      const syncEvent = page.locator('[data-sync-event]');
      await expect(syncEvent).toBeVisible();
      await expect(syncEvent).toContainText('Synced changes from “Polish Intro”');
      await expect(syncEvent).toContainText('Context synced');
      await syncEvent.locator('> summary').click();
      await expect(syncEvent.locator('.file-diffs')).toBeVisible();
      await expect(syncEvent).toContainText('calibrated attention scaling');
      await page.locator('#conversation-panel').screenshot({
        animations: 'disabled',
        path: `test-results/cross-task-sync-timeline-${label}.png`,
      });

      if (label === 'dark') {
        state.failNextSyncError = 'Queue unavailable';
        await notifyChipBtn.click();
        await expect(chip.getByRole('alert')).toContainText('Queue unavailable');
        await notifyChipBtn.press('Enter');
      } else {
        await chip.getByRole('button', { name: 'Remove synced context' }).click();
      }
      await expect(chip).toHaveCount(0);
    }

    await page.close();
  }

  // 4. Conflict handling on Pull banner + Dismiss clears conflict banner + newer edit resurfaces it.
  {
    state = makeInitialState();
    state.places = []; // Verify graceful fallback to filename when section names are unavailable
    const page = await openTaskPage('task-b', { viewport: { width: 1280, height: 820 } });
    const banner = page.locator('[data-task-sync-banner]');
    await expect(banner).toContainText('sections/intro.tex');
    state.conflictNextSyncFiles = ['sections/intro.tex'];
    await clickSyncMenuAction(page, banner, 'Sync & notify agent');
    await expect(banner.getByRole('alert')).toContainText('Overlapping edits in sections/intro.tex');
    await banner.getByRole('button', { name: 'Dismiss' }).click();
    await expect(banner).toHaveCount(0);
    state.tree = 'tree-after-conflict-fix';
    state.manuscriptRevision++;
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(banner).toBeVisible();
    await expect(banner.getByRole('alert')).toHaveCount(0);
    await clickSyncMenuAction(page, banner, 'Sync & notify agent');
    await expect(banner).toHaveCount(0);
    await expect(page.locator('[data-sync-event]')).toContainText('Notified');
    await page.close();
  }

  // 5. Preview error banner: Retry, Dismiss, task switching, and silent 404 clearing.
  {
    state = makeInitialState();
    const failure = { status: 409, json: { error: 'Finish or abort the merge first.' } };
    state.previewFailure = failure;
    const page = await openTaskPage('task-b', { viewport: { width: 1280, height: 820 } });
    const banner = page.locator('[data-task-sync-banner]');
    await expect(banner.getByRole('alert')).toHaveText(failure.json.error);
    await page.screenshot({ animations: 'disabled', path: 'test-results/cross-task-sync-preview-error.png' });
    await page.locator('.task-list .task-title', { hasText: 'Tighten intro claims' }).first().click();
    await expect(banner.getByRole('button', { name: 'Sync options', exact: true })).toBeVisible();
    await expect(banner.getByRole('alert')).toHaveCount(0);
    await page.locator('.task-list .task-title', { hasText: 'Revise method section' }).first().click();
    await expect(banner.getByRole('alert')).toHaveText(failure.json.error);
    // Dismiss hides preview error for the current revision and resurfaces on a new revision.
    await banner.getByRole('button', { name: 'Dismiss' }).click();
    await expect(banner).toHaveCount(0);
    state.manuscriptRevision++;
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(banner.getByRole('alert')).toHaveText(failure.json.error);
    state.previewFailure = undefined;
    await banner.getByRole('button', { name: 'Retry' }).click();
    await expect(banner.getByRole('button', { name: 'Sync options', exact: true })).toBeVisible();
    await expect(banner.getByRole('alert')).toHaveCount(0);
    state.previewFailure = { ...failure, status: 404 };
    state.manuscriptRevision++;
    await expect(banner).toHaveCount(0);
    await page.close();
  }

  // 6. PendingSyncChip dismiss guard when another client replaces context with a pending notification.
  {
    state = makeInitialState();
    const { itemId } = performSync('task-b', 'context');
    const page = await openTaskPage('task-b', { viewport: { width: 390, height: 844 }, colorScheme: 'dark' });
    const chip = page.locator('[data-pending-sync-chip]');
    state.replaceBeforeDismiss = true;
    const request = page.waitForRequest(req => req.method() === 'DELETE');
    await chip.getByRole('button', { name: 'Remove synced context' }).click();
    assert.deepEqual(Object.fromEntries(new URL((await request).url()).searchParams), { revision: itemId, notifyPending: 'false' });
    await expect(chip.getByRole('button', { name: 'Retry' })).toBeVisible();
    assert.equal(state.tasks.find(task => task.id === 'task-b').pendingManuscriptSync.note, 'Check second edit');
    await chip.getByRole('button', { name: 'Remove synced context' }).click();
    await expect(chip).toHaveCount(0);
    await page.close();
  }

  // 7. Revise pending notification at submission time (stale guard on Pull Retry).
  for (const edit of [true, false]) {
    state = makeInitialState();
    const id = 'task-b';
    const receiver = state.tasks.find(task => task.id === id);
    state.rejectNotification = true;
    const page = await openTaskPage(id, { viewport: { width: 1280, height: 820 } });
    const banner = page.locator('[data-task-sync-banner]');
    const row = page.locator('[data-pending-sync-chip]');
    await clickSyncMenuAction(page, banner, 'Sync & notify agent');
    await expect(row.getByRole('alert')).toContainText('Queue unavailable');
    const original = receiver.pendingManuscriptSync.id;
    const updated = { ...receiver.pendingManuscriptSync, revision: 'revised', note: 'Check second edit' };
    await page.route('**/sync-manuscript', async route => {
      receiver.pendingManuscriptSync = updated;
      if (edit) state.aheadTasks.add(id);
      await route.fulfill({ json: { taskId: id, mode: 'notify', status: 'stale', files: [] } });
    }, { times: 1 });
    const request = page.waitForRequest(req => req.url().endsWith('/sync-manuscript'));
    const refreshed = page.waitForResponse(res => res.url().endsWith('/manuscript-updates')
      && receiver.pendingManuscriptSync === updated);
    await row.getByRole('button', { name: 'Retry' }).click();
    assert.deepEqual((await request).postDataJSON().expectedNotificationIds, { [id]: original });
    await refreshed;
    assert.equal(receiver.pendingManuscriptSync.note, 'Check second edit');
    await expect(row.getByRole('button', { name: 'Retry' })).toBeVisible();
    const retry = page.waitForRequest(req => req.url().endsWith('/sync-manuscript'));
    if (edit) await clickSyncMenuAction(page, banner, 'Sync & notify agent');
    else await row.getByRole('button', { name: 'Retry' }).click();
    assert.deepEqual((await retry).postDataJSON().expectedNotificationIds, { [id]: 'revised' });
    await page.close();
  }

  // 8. Delayed Pull reply does not hide newer manuscript edits.
  for (const status of ['synced', 'stale']) {
    state = makeInitialState();
    const page = await openTaskPage('task-b', { viewport: { width: 1280, height: 820 } });
    const banner = page.locator('[data-task-sync-banner]');
    const pull = banner.getByRole('button', { name: 'Sync options', exact: true });
    const gate = Promise.withResolvers();
    await page.route('**/sync-manuscript', async route => {
      await gate.promise;
      await route.fulfill({ json: { taskId: 'task-b', mode: 'context', status, files: [] } });
    });
    await expect(banner).toContainText('+2');
    const submitted = page.waitForRequest(req => req.url().endsWith('/sync-manuscript'));
    await clickSyncMenuAction(page, banner, 'Sync');
    await submitted;
    state.added = 9;
    state.tree = 'tree-9';
    state.manuscriptRevision++;
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(banner).toContainText('+9');
    const recheck = Promise.withResolvers();
    await page.route('**/manuscript-updates', async route => { await recheck.promise; await route.fallback(); });
    gate.resolve();
    await expect(pull).toBeEnabled();
    await expect(banner).toContainText('+9');
    state.added = 10;
    state.tree = 'tree-10';
    recheck.resolve();
    await expect(banner).toContainText('+10');
    await page.close();
  }

  // 9. Blocked Sync & notify agent error clears after local Sync or revert.
  for (const [width, colorScheme, resolution] of [
    [1280, 'light', 'local'], [390, 'dark', 'local'], [390, 'dark', 'revert'],
  ]) {
    state = makeInitialState();
    const page = await openTaskPage('task-b', { viewport: { width, height: 844 }, colorScheme });
    const banner = page.locator('[data-task-sync-banner]');
    const chip = page.locator('[data-pending-sync-chip]');
    const failure = 'Wait for the current review build to finish before syncing.';
    state.failNextSyncError = failure;
    await clickSyncMenuAction(page, banner, 'Sync & notify agent');
    await expect(banner.getByRole('alert')).toHaveText(failure);
    if (resolution === 'revert') {
      state.aheadTasks.delete('task-b');
    } else {
      await clickSyncMenuAction(page, banner, 'Sync');
      await chip.getByRole('button', { name: 'Remove synced context' }).click();
      await expect(chip).toHaveCount(0);
    }
    const refreshed = page.waitForResponse(response => response.url().endsWith('/task-b/manuscript-updates'));
    state.manuscriptRevision++;
    assert.equal((await (await refreshed).json()).ahead, false);
    await expect(page.locator('.task-sync-alert')).toHaveCount(0);
    await expect(banner).toHaveCount(0);
    await page.close();
  }

  // 10. Pending notification retry coexists with a later silent Sync.
  for (const [width, colorScheme] of [[1280, 'light'], [390, 'dark']]) {
    state = makeInitialState();
    state.rejectNotification = true;
    const page = await openTaskPage('task-b', { viewport: { width, height: 844 }, colorScheme });
    const banner = page.locator('[data-task-sync-banner]');
    const chip = page.locator('[data-pending-sync-chip]');
    const preview = () => page.waitForResponse(response => response.url().endsWith('/manuscript-updates'));
    await expect(banner.getByRole('button', { name: 'Sync options', exact: true })).toBeVisible();
    const synced = preview();
    await clickSyncMenuAction(page, banner, 'Sync & notify agent');
    assert.equal((await (await synced).json()).ahead, false);
    await expect(chip).toBeVisible();
    const refreshed = preview();
    state.manuscriptRevision++;
    assert.equal((await (await refreshed).json()).ahead, false);
    await expect(chip.getByRole('alert')).toContainText('Queue unavailable');
    await page.screenshot({ animations: 'disabled', path: `test-results/cross-task-sync-pending-${width}.png` });
    state.aheadTasks.add('task-b');
    state.tree = 'tree-later';
    state.manuscriptRevision++;
    await clickSyncMenuAction(page, banner, 'Sync');
    await expect(banner).toHaveCount(0);
    await expect(chip.getByRole('alert')).toContainText('Queue unavailable');
    await chip.getByRole('button', { name: 'Remove synced context' }).click();
    await expect.poll(() => state.tasks.find(t => t.id === 'task-b').pendingManuscriptSync?.notifyPending).toBe(true);
    await expect(chip.getByRole('alert')).toContainText('Queue unavailable');
    const revision = state.tasks.find(task => task.id === 'task-b').pendingManuscriptSync.id;
    const retry = page.waitForRequest(req => req.url().endsWith('/task-b/sync-manuscript'));
    await chip.getByRole('button', { name: 'Retry' }).press('Enter');
    assert.deepEqual((await retry).postDataJSON(), { mode: 'notify', expectedNotificationIds: { 'task-b': revision } });
    await expect(chip).toHaveCount(0);
    await expect(banner).toHaveCount(0);
    await page.close();
  }

  // 11. Mobile (390px) PendingSyncChip with a very long filename keeps chip & remove button inside the viewport.
  state = makeInitialState();
  state.longFilename = 'sections/very-long-nested-appendix-proofs-and-derivations-and-ablations-2026.tex';
  {
    const page = await openTaskPage('task-b', { viewport: { width: 390, height: 844 }, colorScheme: 'light' });
    const banner = page.locator('[data-task-sync-banner]');
    await expect(banner).toBeVisible();
    await clickSyncMenuAction(page, banner, 'Sync');
    await expect(banner).toHaveCount(0);
    const chip = page.locator('[data-pending-sync-chip] .task-sync-chip');
    const removeBtn = chip.locator('.task-sync-chip-remove');
    await expect(chip).toBeVisible();
    await expect(removeBtn).toBeVisible();
    const chipBox = await chip.boundingBox();
    const removeBox = await removeBtn.boundingBox();
    assert.ok(chipBox && removeBox, 'Expected chip and remove button bounding boxes');
    assert.ok(chipBox.x >= 0 && chipBox.x + chipBox.width <= 390, `Chip overflowed 390px viewport: ${JSON.stringify(chipBox)}`);
    assert.ok(removeBox.x >= 0 && removeBox.x + removeBox.width <= 390, `Chip remove button overflowed 390px viewport: ${JSON.stringify(removeBox)}`);
    assert.ok(removeBox.width >= 18, `Chip remove button collapsed: ${JSON.stringify(removeBox)}`);
    await page.locator('#conversation-panel').screenshot({
      animations: 'disabled',
      path: 'test-results/cross-task-sync-chip-mobile.png',
    });
    await page.close();
  }

  assert.deepEqual(errors, [], `Page errors occurred: ${errors.join('\n')}`);
  console.log('PASS: cross-task-sync UI checks (zero push UI, pull banner + dismiss, conflict/retry, timeline, light/dark/mobile)');
} finally {
  await browser.close();
  await server.close();
}
