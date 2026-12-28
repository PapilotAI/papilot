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
  return {
    ahead: true,
    base: 'rev-base',
    files: [file],
    added: 2,
    removed: 1,
    places: ['Introduction'],
    sources: [{ taskId: 'task-a', title: 'Polish Intro' }],
    ...(withDiff ? { changes: diffChanges.map(c => ({ ...c, path: file })) } : {}),
  };
}

function makeSyncTargets(sourceTaskId) {
  if (sourceTaskId !== 'task-a') return { targets: [], sourceFiles: [] };
  const targets = [];
  if (state.aheadTasks.has('task-c')) {
    targets.push({ taskId: 'task-c', title: 'Tighten intro claims', status: 'reviewing', overlapping: true, overlappingFiles: ['sections/intro.tex'], ahead: true });
  }
  if (state.aheadTasks.has('task-b')) {
    targets.push({ taskId: 'task-b', title: 'Revise method section', status: 'reviewing', overlapping: false, overlappingFiles: [], ahead: true });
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
    if (targetsMatch) return json(makeSyncTargets(targetsMatch[1]));

    const updatesMatch = /^\/api\/tasks\/([^/]+)\/manuscript-updates$/.exec(p);
    if (updatesMatch) return json(makeUpdateSummary(updatesMatch[1], url.searchParams.get('diff') === '1'));

    const batchSyncMatch = /^\/api\/projects\/[^/]+\/sync-manuscript$/.exec(p);
    if (batchSyncMatch && req.method() === 'POST') {
      const body = req.postDataJSON();
      const results = (body.taskIds || []).map(id => id === state.failTarget
        ? { taskId: id, status: 'error', mode: body.mode, files: [], error: 'Queue unavailable' }
        : performSync(id, body.mode, body.note));
      return json({ results });
    }

    const singleSyncMatch = /^\/api\/tasks\/([^/]+)\/sync-manuscript$/.exec(p);
    if (singleSyncMatch && req.method() === 'POST') {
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
      if (t) t.pendingManuscriptSync = null;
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
      await push.locator('[data-sync-action="context"]').click();
      await expect(push.locator('[role="status"]')).toContainText('Synced to 1 task');
      await push.getByRole('button', { name: 'Dismiss' }).click();
      await expect(push).toHaveCount(0);
    }
    await page.close();
  }

  state = makeInitialState();
  state.failTarget = 'task-b';
  {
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
    state.failTarget = undefined;
    await push.locator('[data-sync-action="notify"]').click();
    await expect(failed).toHaveCount(0);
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
