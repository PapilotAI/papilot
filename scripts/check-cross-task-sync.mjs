import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import { tsImport } from 'tsx/esm/api';
import staticFiles from '@fastify/static';
import { chromium, expect } from './playwright.mjs';

const { Fixture } = await tsImport('../engine/tests/ts/helpers.ts', import.meta.url);
const { Repo } = await tsImport('../engine/src/core/git.ts', import.meta.url);
const { worktreeSyncStamp } = await tsImport('../src/server/manuscript.ts', import.meta.url);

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
    failNextSyncError: '',
    upToDateTargets: new Set(),
    longFilename: '',
  };
}

let state = makeInitialState();
const runtime = { connected: true, authenticated: true, account: 'author@example.com', error: null, models: [{ id: 'gpt-5', name: 'GPT-5', isDefault: true, efforts: [], defaultEffort: null }] };

const server = Fastify();
await server.register(staticFiles, { root: path.resolve(process.env.PAPILOT_WEB_DIST || 'dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const baseUrl = `http://127.0.0.1:${server.server.address().port}`;

async function placeChat(page, position) {
  await page.locator('.panel-group:has(#conversation-panel)').getByRole('button', { name: /^Panel position/ }).click();
  await page.getByRole('menuitemradio', { name: position, exact: true }).click();
  if (position === 'Fill the window') await expect(page.locator('.panel-layout')).toHaveAttribute('data-filled');
  else await expect(page.locator('.panel-layout')).not.toHaveAttribute('data-filled');
}

function makeUpdateSummary(taskId, withDiff) {
  if (!state.aheadTasks.has(taskId)) {
    return { ahead: false, base: 'rev-synced', files: [], added: 0, removed: 0 };
  }
  const file = state.longFilename || 'sections/intro.tex';
  const added = state.added ?? 2;
  const extra = Array.from({ length: added - 2 }, (_, index) => `+Calibration example ${index + 1}.`);
  return {
    ahead: true,
    base: 'rev-base',
    files: [file],
    added,
    removed: 1,
    places: ['Introduction'],
    sources: [{ taskId: 'task-a', title: 'Polish Intro' }],
    ...(withDiff ? { changes: diffChanges.map(c => ({
      ...c, path: file, added, diff: [c.diff, ...extra].join('\n'),
    })) } : {}),
  };
}

function makeSyncTargets(sourceTaskId) {
  if (sourceTaskId !== 'task-a') return { targets: [], sourceFiles: [] };
  const targets = [];
  if (state.aheadTasks.has('task-c')) {
    targets.push({ taskId: 'task-c', title: 'Tighten intro claims', status: 'reviewing', overlapping: true, overlappingFiles: ['sections/intro.tex'], ahead: true });
  }
  if (state.aheadTasks.has('task-b') && !state.receiver?.text(['ls-files', '-u'])) {
    targets.push({ taskId: 'task-b', title: 'Revise method section', status: 'reviewing', overlapping: false, overlappingFiles: [], ahead: true });
  }
  for (const target of targets) {
    const pending = state.tasks.find(task => task.id === target.taskId).pendingManuscriptSync;
    target.pendingNotificationId = pending?.notifyPending ? pending.revision ?? pending.id : pending?.retryNotification?.id ?? null;
  }
  return { targets, sourceFiles: ['sections/intro.tex'] };
}

function performSync(taskId, mode, note) {
  if (state.upToDateTargets.has(taskId)) {
    state.aheadTasks.delete(taskId);
    return { taskId, status: 'up_to_date', mode, files: [] };
  }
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
        taskSyncRevisions: state.receiver && { [project.id]: worktreeSyncStamp(state.receiver.root) },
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

    const targetsMatch = /^\/api\/projects\/[^/]+\/tasks\/([^/]+)\/sync-targets$/.exec(p);
    const updatesMatch = /^\/api\/tasks\/([^/]+)\/manuscript-updates$/.exec(p);
    const preview = targetsMatch || updatesMatch;
    if (preview) {
      const task = state.tasks.find(item => item.id === preview[1]);
      assert.ok(state.supportsTaskSync && task?.worktree && task.worktree !== project.path, `Unexpected sync request ${p}`);
    }
    if (targetsMatch && state.targetsError) return route.fulfill({ status: 409, json: { error: state.targetsError } });
    if (targetsMatch) return json(makeSyncTargets(targetsMatch[1]));
    if (updatesMatch && updatesMatch[1] === 'task-b' && state.previewFailure) return route.fulfill(state.previewFailure);
    if (updatesMatch) return json(makeUpdateSummary(updatesMatch[1], url.searchParams.get('diff') === '1'));

    const batchSyncMatch = /^\/api\/projects\/[^/]+\/sync-manuscript$/.exec(p);
    if (batchSyncMatch && req.method() === 'POST') {
      const body = req.postDataJSON();
      const results = (body.taskIds || []).map(id => {
        if (id !== state.failTarget) return performSync(id, body.mode, body.note);
        performSync(id, 'context', body.note);
        const pending = state.tasks.find(task => task.id === id).pendingManuscriptSync;
        pending.notifyPending = true;
        return { taskId: id, status: 'error', mode: body.mode, files: [], pendingNotificationId: pending.id, error: 'Queue unavailable' };
      });
      return json({ results });
    }

    const singleSyncMatch = /^\/api\/tasks\/([^/]+)\/sync-manuscript$/.exec(p);
    if (singleSyncMatch && req.method() === 'POST') {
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
      // Another client synced between rendering the chip and serving DELETE.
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
  // A saved task would request both previews. Neither is valid on the
  // manuscript itself, without a worktree, or with an older server.
  for (const [supportsTaskSync, worktree] of [[true, project.path], [true, ''], [undefined, '/tmp/isolated']]) {
    state = makeInitialState();
    state.supportsTaskSync = supportsTaskSync;
    state.tasks[0].worktree = worktree;
    const page = await openTaskPage('task-a', { viewport: { width: 1280, height: 820 } });
    await expect(page.locator('#conversation-panel').getByText('Added to the paper', { exact: true })).toBeVisible();
    await expect(page.locator('[data-task-sync-banner], [data-task-sync-push]')).toHaveCount(0);
    await page.close();
  }

  // 1. Push Entry Point (right after Applying Task A): Light, Dark (OLED), and Mobile screenshots + interactions.
  for (const [label, viewport, scheme] of [
    ['light', { width: 1280, height: 820 }, 'light'],
    ['dark', { width: 1280, height: 820 }, 'dark'],
    ['mobile', { width: 390, height: 844 }, 'light'],
  ]) {
    state = makeInitialState();
    const page = await openTaskPage('task-a', { viewport, colorScheme: scheme });
    const push = page.locator('[data-task-sync-push]');
    await expect(push).toBeVisible();
    await expect(push.locator('[data-sync-target="task-c"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(push.locator('[data-sync-target="task-c"]')).toContainText('overlap');
    await expect(push.locator('[data-sync-target="task-b"]')).toHaveAttribute('aria-pressed', 'false');
    await expect(push.locator('[data-sync-action="context"]')).toBeEnabled();
    await expect(push.locator('[data-sync-action="notify"]')).toBeEnabled();
    await page.locator('#conversation-panel').screenshot({
      animations: 'disabled',
      path: `test-results/cross-task-sync-push-${label}.png`,
    });

    if (label === 'light') {
      // Type an optional note and Sync & notify the pre-selected overlapping task.
      await push.locator('.task-sync-note').fill('Use alpha_t consistently in intro claims.');
      await push.locator('[data-sync-action="notify"]').click();
      await expect(push.locator('[role="status"]')).toContainText('Synced and notified 1 task');
      await expect(push.locator('[data-sync-target="task-c"]')).toHaveCount(0);
      await expect(push.locator('[data-sync-target="task-b"]')).toBeVisible();

      // Now select Task B and Sync context; Push row collapses to quiet inline confirmation, then disappears on dismiss.
      await push.locator('[data-sync-target="task-b"]').click();
      await push.locator('.task-sync-note').fill('Unsent draft');
      const silent = page.waitForRequest(req => req.url().endsWith('/sync-manuscript'));
      await push.locator('[data-sync-action="context"]').click();
      assert.equal('note' in (await silent).postDataJSON(), false);
      await expect(push.locator('[role="status"]')).toContainText('Synced to 1 task');
      await push.getByRole('button', { name: 'Dismiss' }).click();
      await expect(push).toHaveCount(0);
      state.aheadTasks.add('task-b');
      state.manuscriptRevision++;
      await push.locator('[data-sync-target="task-b"]').click();
      await expect(push.locator('.task-sync-note')).toHaveValue('');
      const blank = page.waitForRequest(req => req.url().endsWith('/sync-manuscript'));
      await push.locator('[data-sync-action="notify"]').click();
      assert.equal('note' in (await blank).postDataJSON(), false);
    }
    await page.close();
  }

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

  // Revise the notification at submission time, before this tab can refresh.
  for (const push of [true, false]) for (const edit of [true, false]) {
    state = makeInitialState();
    const id = push ? 'task-c' : 'task-b';
    const receiver = state.tasks.find(task => task.id === id);
    state.failTarget = push ? id : undefined;
    state.rejectNotification = !push;
    const page = await openTaskPage(push ? 'task-a' : id, { viewport: { width: 1280, height: 820 } });
    const row = page.locator(push ? '[data-task-sync-push]' : '[data-pending-sync-chip]');
    const notify = page.locator(push ? '[data-task-sync-push] [data-sync-action="notify"]' : '[data-task-sync-banner] [data-sync-action="notify"]');
    if (push) await row.locator('.task-sync-note').fill('C only: revise intro');
    await notify.click();
    await expect(row.getByRole('alert')).toContainText('Queue unavailable');
    const original = receiver.pendingManuscriptSync.id;
    const updated = { ...receiver.pendingManuscriptSync, revision: 'revised', note: 'Check second edit' };
    await page.route('**/sync-manuscript', async route => {
      receiver.pendingManuscriptSync = updated;
      if (edit) state.aheadTasks.add(id);
      const result = { taskId: id, mode: 'notify', status: 'stale', files: [] };
      await route.fulfill({ json: push ? { results: [result] } : result });
    }, { times: 1 });
    const request = page.waitForRequest(req => req.url().endsWith('/sync-manuscript'));
    const refreshed = page.waitForResponse(res => res.url().endsWith(push ? '/sync-targets' : '/manuscript-updates')
      && receiver.pendingManuscriptSync === updated);
    await (push ? notify : row.getByRole('button', { name: 'Retry' })).click();
    assert.deepEqual((await request).postDataJSON().expectedNotificationIds, { [id]: original });
    await refreshed;
    assert.equal(receiver.pendingManuscriptSync.note, 'Check second edit');
    if (push) {
      const target = row.locator('[data-sync-target="task-c"]');
      await expect(row.getByRole('alert')).toHaveCount(0);
      if (edit) {
        await expect(target).toHaveAttribute('aria-pressed', 'false');
        await target.click();
        await expect(row.locator('.task-sync-note')).toHaveValue('');
      } else await expect(target).toHaveCount(0);
    } else {
      await expect(row.getByRole('button', { name: 'Retry' })).toBeVisible();
      const retry = page.waitForRequest(req => req.url().endsWith('/sync-manuscript'));
      await (edit ? notify : row.getByRole('button', { name: 'Retry' })).click();
      assert.deepEqual((await retry).postDataJSON().expectedNotificationIds, { [id]: 'revised' });
    }
    await page.close();
  }

  for (const status of ['synced', 'stale']) {
    state = makeInitialState();
    const page = await openTaskPage('task-b', { viewport: { width: 1280, height: 820 } });
    const banner = page.locator('[data-task-sync-banner]');
    const pull = banner.locator('[data-sync-action="context"]');
    const gate = Promise.withResolvers();
    await page.route('**/sync-manuscript', async route => {
      await gate.promise;
      await route.fulfill({ json: { taskId: 'task-b', mode: 'context', status, files: [] } });
    });
    await expect(banner).toContainText('+2');
    const submitted = page.waitForRequest(req => req.url().endsWith('/sync-manuscript'));
    await pull.click();
    await submitted;
    state.added = 9;
    state.manuscriptRevision++;
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(banner).toContainText('+9');
    // Keep the new summary visible until a fresh read confirms what is left.
    const recheck = Promise.withResolvers();
    await page.route('**/manuscript-updates', async route => { await recheck.promise; await route.fallback(); });
    gate.resolve();
    await expect(pull).toBeEnabled();
    await expect(banner).toContainText('+9');
    state.added = 10;
    recheck.resolve();
    await expect(banner).toContainText('+10');
    await page.close();
  }

  for (const outcome of ['completed', 'issued', 'stale']) {
    state = makeInitialState();
    const recipient = state.tasks.find(task => task.id === 'task-c');
    const page = await openTaskPage('task-a', { viewport: { width: 1280, height: 820 } });
    const push = page.locator('[data-task-sync-push]');
    const target = push.locator('[data-sync-target="task-c"]');
    const other = push.locator('[data-sync-target="task-b"]');
    const note = push.locator('.task-sync-note');
    const notify = push.locator('[data-sync-action="notify"]');
    const post = Promise.withResolvers(), discovery = Promise.withResolvers();
    const refresh = async () => {
      const started = page.waitForRequest(req => req.url().endsWith('/sync-targets'));
      state.manuscriptRevision++;
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await started;
    };
    await page.route('**/sync-manuscript', async route => {
      await post.promise;
      if (outcome === 'issued') return route.fallback();
      if (outcome === 'completed') return route.fulfill({ json: { results: [{
        taskId: recipient.id, mode: 'notify', status: 'error', files: [], pendingNotificationId: 'issued', error: 'Queue unavailable',
      }] } });
      await route.fulfill({ json: { results: [{ taskId: recipient.id, mode: 'notify', status: 'stale', files: [] }] } });
    }, { times: 1 });
    await note.fill('Keep this note');
    const submitted = page.waitForRequest(req => req.url().endsWith('/sync-manuscript'));
    await notify.click();
    await submitted;
    if (outcome === 'completed') {
      state.aheadTasks.delete(recipient.id);
      recipient.pendingManuscriptSync = { id: 'issued', notifyPending: true };
      await refresh();
      await expect(target).toHaveCount(0);
      recipient.pendingManuscriptSync = null;
      state.aheadTasks.add(recipient.id);
      await refresh();
      await expect(target).toHaveAttribute('aria-pressed', 'false');
      post.resolve();
      await expect(target).toBeEnabled();
      await expect(target).toHaveAttribute('aria-pressed', 'false');
      await expect(push.getByRole('alert')).toHaveCount(0);
      await target.click();
      await expect(note).toHaveValue('');
      await page.close();
      continue;
    }
    if (outcome === 'issued') {
      state.failTarget = recipient.id;
      state.aheadTasks.delete('task-b');
      await refresh();
      await expect(other).toHaveCount(0);
      post.resolve();
      await expect(push.getByRole('alert')).toContainText('Queue unavailable');
      state.aheadTasks.add('task-b');
      await refresh();
      await expect(other).toBeEnabled();
      await expect(target).toHaveAttribute('aria-pressed', 'true');
      await expect(note).toHaveValue('Keep this note');
      await expect(push.getByRole('alert')).toContainText('Queue unavailable');
    } else {
      recipient.pendingManuscriptSync = { id: 'new', notifyPending: true };
      await page.route('**/sync-targets', async route => { await discovery.promise; await route.fallback(); }, { times: 1 });
      await refresh();
      post.resolve();
      await expect(other).toBeEnabled();
      discovery.resolve();
      await expect(target).toHaveAttribute('aria-pressed', 'false');
      await target.click();
      await expect(note).toHaveValue('');
    }
    const revision = recipient.pendingManuscriptSync.id;
    const retry = page.waitForRequest(req => req.url().endsWith('/sync-manuscript'));
    await notify.click();
    assert.deepEqual((await retry).postDataJSON().expectedNotificationIds, { 'task-c': revision });
    await page.close();
  }

  // Neither a lost request nor a late batch result may undo newer discovery.
  const delayed = ['error', 'stale', 'conflict', 'synced'];
  for (const outcome of ['unsent', 'in flight', 'failed', ...delayed]) for (const previous of [null, 'original']) {
    const batch = delayed.includes(outcome);
    state = makeInitialState();
    const recipient = state.tasks.find(task => task.id === 'task-c');
    if (previous) recipient.pendingManuscriptSync = { id: previous, notifyPending: true };
    const page = await openTaskPage('task-a', { viewport: { width: 1280, height: 820 } });
    const push = page.locator('[data-task-sync-push]');
    const target = push.locator('[data-sync-target="task-c"]');
    const note = push.locator('.task-sync-note');
    const notify = push.locator('[data-sync-action="notify"]');
    const refresh = async () => {
      const response = page.waitForResponse(res => res.url().endsWith('/sync-targets'));
      state.manuscriptRevision++;
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await (await response).finished();
    };
    const responseGate = Promise.withResolvers();
    await note.fill('OLD');
    if (outcome !== 'unsent') {
      await page.route('**/sync-manuscript', async route => {
        if (outcome === 'in flight' || batch) await responseGate.promise;
        if (batch) return route.fulfill({ json: { results: [{
          taskId: recipient.id, mode: 'notify', status: outcome, pendingNotificationId: previous, files: [], error: 'Old failure',
        }] } });
        await route.abort('connectionreset');
      }, { times: 1 });
      const first = page.waitForRequest(req => req.url().endsWith('/sync-manuscript'));
      await notify.click();
      assert.deepEqual((await first).postDataJSON(), {
        sourceTaskId: 'task-a', taskIds: ['task-c'], mode: 'notify', note: 'OLD',
        ...(previous && { expectedNotificationIds: { 'task-c': previous } }),
      });
      if (outcome === 'failed') {
        await expect(push.getByRole('alert')).toBeVisible();
        if (!previous) await push.screenshot({ path: 'test-results/cross-task-sync-connection-reset.png' });
      }
    }
    await refresh();
    await expect(note).toHaveValue('OLD');
    state.aheadTasks.delete('task-b');
    recipient.pendingManuscriptSync = { id: previous ?? 'new', revision: 'updated', notifyPending: true, note: 'NEW' };
    await refresh();
    await refresh();
    await expect(target).toHaveAttribute('aria-pressed', 'false');
    responseGate.resolve();
    await expect(target).toBeEnabled();
    await expect(push.locator('[data-sync-target="task-b"]')).toHaveCount(0);
    await expect(target).toHaveAttribute('aria-pressed', 'false');
    await expect(push.getByRole('alert')).toHaveCount(0);
    await target.click();
    await expect(note).toHaveValue('');
    const submission = page.waitForRequest(req => req.url().endsWith('/sync-manuscript'));
    await notify.click();
    assert.deepEqual((await submission).postDataJSON(), {
      sourceTaskId: 'task-a', taskIds: ['task-c'], mode: 'notify', expectedNotificationIds: { 'task-c': 'updated' },
    });
    await page.close();
  }

  // Another client can admit a previously rejected notification without
  // advancing the manuscript. Discovery must retire only the resolved retry.
  for (const resolution of ['first conflict', 'conflict', 'new edit', 'before', 'after']) {
    const resolveBeforeSubmit = resolution === 'before';
    state = makeInitialState();
    state.failTarget = 'task-c';
    const page = await openTaskPage('task-a', { viewport: { width: 1280, height: 820 } });
    const push = page.locator('[data-task-sync-push]');
    const target = push.locator('[data-sync-target="task-c"]');
    const refresh = async (expected = []) => {
      const response = page.waitForResponse(res => res.url().endsWith('/sync-targets'));
      state.manuscriptRevision++;
      assert.deepEqual((await (await response).json()).targets.map(item => item.taskId), expected);
    };
    const note = push.locator('.task-sync-note');
    await note.fill('C only: revise intro');
    if (resolution !== 'first conflict') {
      await push.locator('[data-sync-action="notify"]').click();
      await expect(push.getByRole('alert')).toContainText('Queue unavailable');
      await refresh(['task-b']);
      await expect(target).toHaveAttribute('aria-pressed', 'true');
    }
    if (resolution === 'new edit' || resolution.endsWith('conflict')) {
      const recipient = state.tasks.find(task => task.id === 'task-c');
      if (resolution.endsWith('conflict')) {
        state.aheadTasks.add(recipient.id);
        await refresh(['task-c', 'task-b']);
        await page.route('**/sync-manuscript', route => route.fulfill({ json: { results: [
          { taskId: recipient.id, mode: 'notify', status: 'conflict', files: ['main.tex'] },
        ] } }), { times: 1 });
        const retry = page.waitForRequest(req => req.url().endsWith('/sync-manuscript'));
        await push.locator('[data-sync-action="notify"]').click();
        assert.deepEqual((await retry).postDataJSON().expectedNotificationIds, recipient.pendingManuscriptSync ? { 'task-c': recipient.pendingManuscriptSync.id } : undefined);
        await expect(push.getByRole('alert')).toContainText('Overlapping edits');
        await expect(note).toHaveValue('C only: revise intro');
        recipient.pendingManuscriptSync = { ...recipient.pendingManuscriptSync, notifyPending: true, revision: 'updated', note: 'Check second edit' };
      } else recipient.pendingManuscriptSync = null;
      state.aheadTasks.add(recipient.id);
      for (let i = 0; i < 2; i++) await refresh(['task-c', 'task-b']);
      await expect(target).toHaveAttribute('aria-pressed', 'false');
      await expect(push.getByRole('alert')).toHaveCount(0);
      await target.click();
      await expect(note).toHaveValue('');
      state.failTarget = undefined;
      const submission = page.waitForRequest(req => req.url().endsWith('/sync-manuscript'));
      await push.locator('[data-sync-action="notify"]').click();
      assert.deepEqual((await submission).postDataJSON(), {
        sourceTaskId: 'task-a', taskIds: ['task-c'], mode: 'notify',
        ...(resolution.endsWith('conflict') && { expectedNotificationIds: { 'task-c': 'updated' } }),
      });
      await page.close();
      continue;
    }
    // A successful batch for B must not forget C's retry or select C again.
    await target.click();
    await push.locator('[data-sync-target="task-b"]').click();
    await expect(note).toHaveValue('');
    await note.fill('B only: revise methods');
    const resolveRetry = async () => {
      const other = await openTaskPage('task-c', { viewport: { width: 1280, height: 820 } });
      const chip = other.locator('[data-pending-sync-chip]');
      await chip.getByRole('button', { name: 'Retry' }).click();
      await expect(chip).toHaveCount(0);
      await other.close();
      await refresh(resolveBeforeSubmit ? ['task-b'] : []);
      await expect(target).toHaveCount(0);
      await expect(push.getByRole('alert')).toHaveCount(0);
    };
    if (resolveBeforeSubmit) {
      await resolveRetry();
      await expect(push.locator('[data-sync-target="task-b"]')).toHaveAttribute('aria-pressed', 'true');
      await expect(note).toHaveValue('B only: revise methods');
    }
    const submitted = page.waitForRequest(req => req.url().endsWith('/sync-manuscript'));
    await push.locator('[data-sync-action="notify"]').press('Enter');
    assert.deepEqual((await submitted).postDataJSON(), {
      sourceTaskId: 'task-a', taskIds: ['task-b'], mode: 'notify', note: 'B only: revise methods',
    });
    await expect(push.getByRole('status')).toContainText('Synced and notified 1 task');
    if (resolveBeforeSubmit) { await page.close(); continue; }
    await refresh();
    await refresh();
    assert.equal(state.tasks.find(item => item.id === 'task-c').pendingManuscriptSync?.notifyPending, true);
    await expect(target).toHaveAttribute('aria-pressed', 'false');
    await expect(push.getByRole('alert')).toContainText('Tighten intro claims — Queue unavailable');
    await expect(push.locator('[data-sync-action="notify"]')).toBeDisabled();
    await push.screenshot({ animations: 'disabled', path: 'test-results/cross-task-sync-other-batch.png' });
    await target.click();
    for (const replacement of [undefined, 'C only: shorten intro']) {
      if (replacement) await note.fill(replacement);
      const revision = state.tasks.find(task => task.id === 'task-c').pendingManuscriptSync.id;
      const retry = page.waitForRequest(req => req.url().endsWith('/sync-manuscript'));
      await push.locator('[data-sync-action="notify"]').click();
      assert.deepEqual((await retry).postDataJSON(), {
        sourceTaskId: 'task-a', taskIds: ['task-c'], mode: 'notify', expectedNotificationIds: { 'task-c': revision }, ...(replacement && { note: replacement }),
      });
      await expect(push.getByRole('alert')).toContainText('Queue unavailable');
    }
    await target.click();
    await resolveRetry();
    await refresh();
    state.aheadTasks.add('task-c');
    state.manuscriptRevision++;
    await expect(target).toHaveAttribute('aria-pressed', 'false');
    await page.close();
  }

  // The manuscript stays unchanged when another checkout aborts a merge.
  for (const sparse of [false, true]) {
    state = makeInitialState();
    const disk = new Fixture();
    try {
      disk.divergeMethod();
      const receiver = state.receiver = new Repo(path.join(disk.base, 'receiver'));
      disk.repo.run(['worktree', 'add', '-q', '--detach', receiver.root, 'HEAD']);
      if (sparse) {
        receiver.run(['sparse-checkout', 'set', '--cone', '--sparse-index', 'paper/other']);
        assert.match(receiver.text(['ls-files', '--sparse', '-s']), /^040000 .*\tpaper\/sections\/$/m);
      }
      receiver.run(['merge', 'other'], { check: false });
      assert.ok(receiver.text(['ls-files', '-u']));
      const page = await openTaskPage('task-a', { viewport: { width: 1280, height: 820 } });
      const push = page.locator('[data-task-sync-push]');
      await expect(push.locator('[data-sync-target="task-c"]')).toBeVisible();
      await expect(push.locator('[data-sync-target="task-b"]')).toHaveCount(0);
      receiver.run(['merge', '--abort']);
      await expect(push.locator('[data-sync-target="task-b"]')).toBeVisible();
      await page.close();
    } finally { await disk.close(); }
  }

  {
    state = makeInitialState();
    const failure = { status: 409, json: { error: 'Finish or abort the merge first.' } };
    state.previewFailure = failure;
    const page = await openTaskPage('task-b', { viewport: { width: 1280, height: 820 } });
    const banner = page.locator('[data-task-sync-banner]');
    await expect(banner.getByRole('alert')).toHaveText(failure.json.error);
    await page.screenshot({ animations: 'disabled', path: 'test-results/cross-task-sync-preview-error.png' });
    await page.locator('.task-list .task-title', { hasText: 'Tighten intro claims' }).first().click();
    await expect(banner.locator('[data-sync-action="diff"]')).toBeVisible();
    await expect(banner.getByRole('alert')).toHaveCount(0);
    await page.locator('.task-list .task-title', { hasText: 'Revise method section' }).first().click();
    await expect(banner.getByRole('alert')).toHaveText(failure.json.error);
    state.previewFailure = undefined;
    await banner.getByRole('button', { name: 'Retry' }).click();
    await expect(banner.locator('[data-sync-action="diff"]')).toBeVisible();
    await expect(banner.getByRole('alert')).toHaveCount(0);
    state.previewFailure = { ...failure, status: 404 };
    state.manuscriptRevision++;
    await expect(banner).toHaveCount(0);
    await page.close();
  }

  for (const [width, colorScheme, resolution] of [
    [1280, 'light', 'local'], [390, 'dark', 'local'],
    [1280, 'light', 'remote'], [390, 'dark', 'revert'],
  ]) {
    state = makeInitialState();
    const page = await openTaskPage('task-b', { viewport: { width, height: 844 }, colorScheme });
    const banner = page.locator('[data-task-sync-banner]');
    const chip = page.locator('[data-pending-sync-chip]');
    const failure = 'Wait for the current review build to finish before syncing.';
    state.failNextSyncError = failure;
    await banner.locator('[data-sync-action="notify"]').click();
    await expect(banner.getByRole('alert')).toHaveText(failure);
    if (resolution === 'revert') {
      state.aheadTasks.delete('task-b');
    } else {
      if (resolution === 'remote') {
        const other = await openTaskPage('task-a', { viewport: { width, height: 844 } });
        const push = other.locator('[data-task-sync-push]');
        await push.locator('[data-sync-target="task-b"]').click();
        await push.locator('[data-sync-action="context"]').click();
        await expect(chip).toBeVisible();
        await other.close();
      } else {
        await banner.locator('[data-sync-action="context"]').click();
      }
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

  for (const [width, colorScheme] of [[1280, 'light'], [390, 'dark']]) {
    state = makeInitialState();
    state.rejectNotification = true;
    const page = await openTaskPage('task-b', { viewport: { width, height: 844 }, colorScheme });
    const chip = page.locator('[data-pending-sync-chip]');
    const preview = () => page.waitForResponse(response => response.url().endsWith('/manuscript-updates'));
    const button = page.locator('[data-task-sync-banner] [data-sync-action="notify"]');
    await expect(button).toBeVisible();
    const synced = preview();
    await button.click();
    assert.equal((await (await synced).json()).ahead, false);
    await expect(chip).toBeVisible();
    const refreshed = preview();
    state.manuscriptRevision++;
    assert.equal((await (await refreshed).json()).ahead, false);
    await expect(chip.getByRole('alert')).toContainText('Queue unavailable');
    await page.screenshot({ animations: 'disabled', path: `test-results/cross-task-sync-pending-${width}.png` });
    // A later silent sync can coexist with the original Retry action.
    state.aheadTasks.add('task-b');
    state.manuscriptRevision++;
    await page.locator('[data-task-sync-banner] [data-sync-action="context"]').click();
    await expect(page.locator('[data-task-sync-banner]')).toHaveCount(0);
    await expect(chip.getByRole('alert')).toContainText('Queue unavailable');
    await chip.getByRole('button', { name: 'Remove synced context' }).click();
    await expect.poll(() => state.tasks.find(t => t.id === 'task-b').pendingManuscriptSync?.notifyPending).toBe(true);
    await expect(chip.getByRole('alert')).toContainText('Queue unavailable');
    const revision = state.tasks.find(task => task.id === 'task-b').pendingManuscriptSync.id;
    const retry = page.waitForRequest(req => req.url().endsWith('/task-b/sync-manuscript'));
    await chip.getByRole('button', { name: 'Retry' }).press('Enter');
    assert.deepEqual((await retry).postDataJSON(), { mode: 'notify', expectedNotificationIds: { 'task-b': revision } });
    await expect(chip).toHaveCount(0);
    await expect(page.locator('[data-task-sync-banner]')).toHaveCount(0);
    await page.close();
  }

  // A manuscript-wide failure blocks Push until a fresh preview succeeds.
  {
    state = makeInitialState();
    state.targetsError = 'Finish or abort the merge first.';
    const page = await openTaskPage('task-a', { viewport: { width: 390, height: 844 } });
    const push = page.locator('[data-task-sync-push]');
    await expect(push.getByRole('alert')).toHaveText(state.targetsError);
    await expect(push.locator('[data-sync-target]')).toHaveCount(0);
    await page.screenshot({ animations: 'disabled', path: 'test-results/cross-task-sync-push-error.png' });
    state.targetsError = '';
    state.aheadTasks.delete('task-b');
    const discovery = page.waitForResponse(res => res.url().endsWith('/sync-targets'));
    await push.getByRole('button', { name: 'Retry' }).press('Enter');
    assert.equal((await discovery).status(), 200);
    await expect(push.locator('[data-sync-target="task-c"]')).toBeVisible();
    await expect(push.getByRole('alert')).toHaveCount(0);
    await push.locator('[data-sync-action="context"]').click();
    await expect(push.getByRole('status')).toContainText('Synced to 1 task');
    await page.close();
  }

  for (const change of ['retry', 'archived', 'deleted', 'deleting', 'uncertain']) {
    state = makeInitialState();
    state.failTarget = 'task-b';
    const page = await openTaskPage('task-a', { viewport: { width: 1280, height: 820 } });
    const push = page.locator('[data-task-sync-push]');
    const failed = push.locator('[data-sync-target="task-b"]');
    await failed.click();
    await push.locator('.task-sync-note').fill('Retry this note');
    await push.locator('[data-sync-action="notify"]').click();
    await expect(push.getByRole('alert')).toContainText('Queue unavailable');
    await expect(push.getByRole('status')).toContainText('Synced and notified 1 task');
    await expect(push.locator('[data-sync-target="task-c"]')).toHaveCount(0);
    await expect(failed).toHaveAttribute('aria-pressed', 'true');
    await expect(push.locator('.task-sync-note')).toHaveValue('Retry this note');
    // A saved notification stays retryable only while the recipient is eligible.
    assert.equal(state.aheadTasks.has('task-b'), false);
    state.failTarget = undefined;
    const target = state.tasks.find(item => item.id === 'task-b');
    const refreshed = page.waitForResponse(response => response.url().endsWith('/sync-targets'));
    if (change === 'archived') target.archivedAt = Date.now();
    else if (change === 'deleted') state.tasks = state.tasks.filter(item => item !== target);
    else if (change === 'retry') state.manuscriptRevision++;
    else target.status = change;
    await refreshed;
    if (change === 'retry') {
      await expect(failed).toHaveAttribute('aria-pressed', 'true');
      await expect(push.locator('.task-sync-note')).toHaveValue('Retry this note');
    } else {
      await expect(failed).toHaveCount(0);
      await expect(push.locator('[data-sync-action]')).toHaveCount(0);
      state.aheadTasks.add('task-c');
      state.manuscriptRevision++;
      await push.locator('[data-sync-target="task-c"]').click();
      await expect(push.locator('.task-sync-note')).toHaveValue('');
    }
    const submitted = page.waitForRequest(request => request.url().endsWith('/sync-manuscript'));
    await push.locator('[data-sync-action="notify"]').press('Enter');
    assert.deepEqual((await submitted).postDataJSON().taskIds, [change === 'retry' ? 'task-b' : 'task-c']);
    await expect(push.locator('[data-sync-target]')).toHaveCount(0);
    await page.close();
  }

  // 1b. Push row removes resolved up_to_date targets cleanly (Minor 12).
  state = makeInitialState();
  state.upToDateTargets.add('task-c');
  {
    const page = await openTaskPage('task-a', { viewport: { width: 1280, height: 820 }, colorScheme: 'light' });
    const push = page.locator('[data-task-sync-push]');
    await expect(push.locator('[data-sync-target="task-c"]')).toBeVisible();
    await push.locator('[data-sync-action="context"]').click();
    await expect(push.locator('[data-sync-target="task-c"]')).toHaveCount(0);
    await expect(push.locator('[data-sync-target="task-b"]')).toBeVisible();
    await page.close();
  }

  // 2. Motivated UI: when no other active tasks need syncing, Push row renders NOTHING.
  state = makeInitialState();
  state.aheadTasks.clear();
  {
    const page = await openTaskPage('task-a', { viewport: { width: 1280, height: 820 }, colorScheme: 'light' });
    await expect(page.locator('.task-saved')).toBeVisible();
    await expect(page.locator('[data-task-sync-push]')).toHaveCount(0);
    await page.close();
  }

  // 3. Pull Entry Point on Task B: Banner above composer + Diff <dialog> + Sync context -> Chip + Expandable timeline item.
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
    await expect(banner).toContainText('sections/intro.tex');
    await page.locator('#conversation-panel').screenshot({
      animations: 'disabled',
      path: `test-results/cross-task-sync-pull-${label}.png`,
    });

    if (label !== 'mobile') {
      // Open native <dialog> diff preview and verify Escape dismisses it cleanly.
      await banner.locator('[data-sync-action="diff"]').click();
      const dialog = page.locator('dialog[open][data-task-sync-dialog]');
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText('calibrated attention scaling');
      await expect(dialog).toContainText('Sections: Introduction');
      await page.screenshot({
        animations: 'disabled',
        path: `test-results/cross-task-sync-diff-dialog-${label}.png`,
      });
      if (label === 'light') {
        // Trigger a sync error while the Diff <dialog> is open and verify it renders visibly INSIDE the dialog (Important 11).
        state.failNextSyncError = 'Finish reviewing pending changes before syncing manuscript updates.';
        await dialog.getByRole('button', { name: 'Sync context' }).click();
        const dialogAlert = dialog.locator('[data-task-sync-dialog-error]');
        await expect(dialogAlert).toBeVisible();
        await expect(dialogAlert).toContainText('Finish reviewing pending changes before syncing manuscript updates.');
        await page.screenshot({
          animations: 'disabled',
          path: 'test-results/cross-task-sync-dialog-error-light.png',
        });
      }
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);

      // Click Sync context: banner disappears, removable chip appears in composer, and compact sync event appears in timeline.
      await banner.locator('[data-sync-action="context"]').click();
      await expect(banner).toHaveCount(0);
      const chip = page.locator('[data-pending-sync-chip]');
      await expect(chip).toBeVisible();
      await expect(chip).toContainText('Synced from “Polish Intro”');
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

      // Removing the synced context chip dismisses it cleanly.
      if (label === 'dark') {
        const retry = chip.getByRole('button', { name: 'Sync & notify' });
        state.failNextSyncError = 'Queue unavailable';
        await retry.click();
        await expect(chip.getByRole('alert')).toContainText('Queue unavailable');
        await retry.press('Enter');
      } else await chip.getByRole('button', { name: 'Remove synced context' }).click();
      await expect(chip).toHaveCount(0);
    }

    await page.close();
  }

  // Keep the modal open across revisions, including a slow, superseded detail request.
  state = makeInitialState();
  state.added = 7;
  {
    const page = await openTaskPage('task-b', { viewport: { width: 390, height: 844 } });
    const banner = page.locator('[data-task-sync-banner]');
    await banner.locator('[data-sync-action="diff"]').click();
    const dialog = page.locator('dialog[open][data-task-sync-dialog]');
    const delta = dialog.locator('.task-sync-dialog-head ins');
    await expect(delta).toHaveText('+7');
    await expect(dialog).toContainText('calibrated attention scaling');

    await expect(dialog).toContainText('Calibration example 5.');
    await expect(dialog).not.toContainText('Calibration example 10.');
    const slow = Promise.withResolvers();
    await page.route('**/manuscript-updates?diff=1', async route => {
      const obsolete = makeUpdateSummary('task-b', true);
      await slow.promise;
      await route.fulfill({ json: obsolete });
    }, { times: 1 });
    state.added = 9;
    state.manuscriptRevision++;
    await expect(banner).toContainText('+9');
    await expect(dialog.getByRole('status')).toContainText('Loading diff');
    await expect(dialog.getByRole('button', { name: 'Sync context' })).toBeDisabled();
    await expect(dialog.getByRole('button', { name: 'Sync & notify' })).toBeDisabled();
    await expect(dialog.locator('.file-diffs')).toHaveCount(0);
    await page.screenshot({ animations: 'disabled', path: 'test-results/cross-task-sync-diff-loading-mobile.png' });
    state.added = 12;
    state.manuscriptRevision++;
    await expect(delta).toHaveText('+12');
    slow.resolve();
    await expect(dialog.getByRole('button', { name: 'Sync context' })).toBeEnabled();
    await page.screenshot({ animations: 'disabled', path: 'test-results/cross-task-sync-diff-dialog-mobile.png' });
    await expect(delta).toHaveText('+12');
    await expect(dialog).toContainText('Calibration example 10.');
    state.aheadTasks.delete('task-b');
    state.manuscriptRevision++;
    await expect(dialog).toHaveCount(0);
    await expect(banner).toHaveCount(0);
    await page.close();
  }

  // 4. Mobile (390px) PendingSyncChip with a very long filename keeps chip & remove button inside the viewport (Important 11).
  state = makeInitialState();
  state.longFilename = 'sections/very-long-nested-appendix-proofs-and-derivations-and-ablations-2026.tex';
  {
    const page = await openTaskPage('task-b', { viewport: { width: 390, height: 844 }, colorScheme: 'light' });
    const banner = page.locator('[data-task-sync-banner]');
    await expect(banner).toBeVisible();
    await banner.locator('[data-sync-action="context"]').click();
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
  console.log('PASS: cross-task-sync UI checks (push, pull, diff dialog, timeline, light/dark/mobile)');
} finally {
  await browser.close();
  await server.close();
}
