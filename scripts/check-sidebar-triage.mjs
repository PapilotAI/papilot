import { readyRequirements } from './required-tools-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { afterRender, chromium, expect } from './playwright.mjs';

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
  const { extraTasks = 0, archived = [], pinnedTaskIds = [], bumpRenameTimestamp = false, bumpArchiveTimestamp = false, controlledClock = false, runningTaskId, panels, ...contextOptions } = options;
  const context = await browser.newContext({
    locale: 'en-US',
    viewport: { width: 1200, height: 780 },
    ...contextOptions,
  });
  await context.addInitScript(layout => {
    if (layout) localStorage.setItem('papilot:panels', JSON.stringify(layout));
    localStorage.setItem('papilot:project', 'paper');
    localStorage.setItem('papilot:task', 't-top');
  }, panels);
  const page = await context.newPage();
  if (controlledClock) await page.clock.install({ time: now });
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

  for (const id of archived) tasks.find(task => task.id === id).archivedAt = now;
  if (runningTaskId) tasks.find(task => task.id === runningTaskId).status = 'running';
  const snapshot = {
    version: 'test',
    csrf: 'fixture',
    projects: [{ id: 'paper', name: 'Attention Mechanics', path: '/tmp/paper' }],
    tasks,
    pinnedTaskIds,
    requests: [],
    runtime,
    runtimes: { papilot: runtime, claude: runtime, codex: runtime, antigravity: runtime, kimi: runtime },
  };

  const log = {
    items: [],
    noteResults: [],
    returns: 0,
    undoReturns: [],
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

  const note = {
    key: 'm-notes-u1:0', itemId: 'm-notes-u1', index: 0, round: 1, state: 'waiting',
    note: itemsByTask['t-notes'].items[0].meta.notes[0], changes: [], returned: false,
  };
  const holds = {
    notes: null,
    returnNote: null,
    archive: null,
    afterCommit: null,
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
    if (pathname.endsWith('/library')) return json({
      bibs: [], entries: [], citations: [], absent: [], missing: [], duplicates: [], similar: [], suggestions: [],
      checks: {}, pending: 0, confirmed: {}, uncited: 0, library: { pending: 0, entries: {} },
    });
    if (pathname.endsWith('/git/history')) return json({ versions: [], next: null });
    if (pathname.endsWith('/git/overview')) return json({ worktrees: [], commits: [], truncated: false });
    if (pathname.endsWith('/git')) return json({ files: [], branch: 'main' });
    if (pathname.endsWith('/manuscript')) return json({ git: { files: [] }, annotations: [], build: { status: 'ready', current: true } });

    const itemsMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/items$/);
    if (itemsMatch) {
      const id = decodeURIComponent(itemsMatch[1]);
      const since = url.searchParams.get('since') || '';
      log.items.push({ id, since, at: Date.now() });
      const entry = itemsByTask[id] || { revision: 'rev-0', items: [] };
      const hold = holds.items.get(id);
      if (hold) {
        if (hold.once) holds.items.delete(id);
        if (hold.delayMs) await new Promise(r => setTimeout(r, hold.delayMs));
        if (hold.promise) await hold.promise;
        if (hold.fail) return route.fulfill({ status: 503, json: { error: 'Timeline unavailable' } });
        if (hold.response) return json(hold.response);
      }
      if (since && since === entry.revision) {
        return json({ items: [], revision: entry.revision, partial: true });
      }
      return json(entry);
    }

    const notesMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/note-results$/);
    if (notesMatch) {
      const id = decodeURIComponent(notesMatch[1]);
      log.noteResults.push({ id, at: Date.now() });
      const notes = id === 't-notes' ? [{ ...note }] : [];
      if (holds.notes && await holds.notes === 'fail') return route.fulfill({ status: 503, json: { error: 'Notes unavailable' } });
      return json({ notes });
    }
    if (pathname === '/api/tasks/t-notes/notes/note-1/return' && route.request().method() === 'POST') {
      log.returns++;
      if (holds.returnNote && await holds.returnNote === 'fail') {
        return route.fulfill({ status: 503, json: { error: 'Retry the return.' } });
      }
      note.returned = true;
      note.undoReturnAt = now;
      return json({ ...note.note, id: 'returned-note-1', projectId: 'paper', createdAt: now, moved: true });
    }

    if (pathname === '/api/tasks/t-notes/notes/note-1/undo-return' && route.request().method() === 'POST') {
      log.undoReturns.push(route.request().postDataJSON());
      note.returned = false;
      delete note.undoReturnAt;
      return json({ returned: false });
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
      if (holds.afterCommit) await holds.afterCommit;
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
        if (await pending === 'fail') return route.fulfill({ status: 503, json: { error: 'Retry the undo.' } });
      }
      const task = snapshot.tasks.find(t => t.id === id);
      if (task && bumpArchiveTimestamp) task.updatedAt = Date.now();
      if (task) task.archivedAt = body.archived ? Date.now() : undefined;
      if (holds.afterCommit) await holds.afterCommit;
      return json(task || {});
    }

    if (pathname.includes('/pdf') || pathname.includes('/publish') || pathname.includes('/compile')) {
      log.forbidden.push(pathname);
      return route.fulfill({ status: 404, json: { error: 'Not found' } });
    }

    return json({});
  });

  await page.goto(baseUrl);
  await expect(page.locator('.task-row')).toHaveCount(archived.includes('t-top') ? archived.length : tasks.length - archived.length);
  await expect(page.locator('[data-task="t-top"]')).toHaveClass(/\bactive\b/);
  return { context, page, snapshot, log, holds, note, itemsByTask };
}

async function checkPendingNotes() {
  const { context, page, snapshot, holds, log } = await setupFixture();
  const pending = Promise.withResolvers();
  holds.notes = pending.promise;
  try {
    const row = page.locator('[data-task="t-notes"]');
    await row.hover();
    await expect.poll(() => log.noteResults.length).toBe(1);
    await row.locator('.task-link').click();
    await expect(page.getByText('Prefetched notes response ready.')).toBeVisible();
    // Two consecutive automatic snapshot polls must complete while notes are held.
    for (const title of ['First snapshot', 'Second snapshot']) {
      snapshot.tasks.find(task => task.id === 't-top').title = title;
      await expect(page.locator('[data-task="t-top"] .task-title')).toHaveText(title);
    }
    assert.equal(log.noteResults.length, 1, 'selection must join the pending notes request');
  } finally {
    pending.resolve();
  }
  await expect(page.locator('.note-return-toggle')).toHaveAccessibleName('Note 1 · Return to manuscript');
  assert.equal(log.noteResults.length, 1);
  await context.close();
}

async function checkDelayedNotes(source) {
  const { context, page, note, holds, log } = await setupFixture();
  const pending = Promise.withResolvers();
  try {
    await page.clock.setFixedTime(now);
    const row = page.locator('[data-task="t-notes"] .task-link');
    const toggle = page.locator('.note-return-toggle');
    holds.notes = pending.promise;
    if (source === 'foreground') {
      await row.press('Enter');
      await expect.poll(() => log.noteResults.length).toBe(1);
      await page.locator('[data-task="t-top"] .task-link').press('Enter');
      await expect(page.locator('[data-task="t-top"]')).toHaveClass(/\bactive\b/);
    } else {
      await row.hover();
      await expect.poll(() => log.noteResults.length).toBe(1);
    }
    // Only the held GET saw the old disposition. The task metadata is unchanged.
    holds.notes = null;
    note.returned = true;
    note.undoReturnAt = now;
    await page.clock.setFixedTime(now + 3500);
    if (source === 'completed') {
      const response = page.waitForResponse(res => res.url().endsWith('/t-notes/note-results'));
      pending.resolve();
      await (await response).finished();
      await afterRender(page);
    }
    if (source === 'hover') await row.click();
    else await row.press('Enter');
    await expect(toggle).toHaveAccessibleName('Note 1 · Undo return to manuscript');
    pending.resolve();
    await afterRender(page);
    await expect(toggle).toHaveAccessibleName('Note 1 · Undo return to manuscript');
    assert.equal(log.noteResults.length, 2, 'selection must replace an aged read exactly once');
  } finally {
    pending.resolve();
    await context.close();
  }
}

async function checkReselectedTimeline() {
  const { context, page, holds, log } = await setupFixture();
  const pending = Promise.withResolvers();
  try {
    await page.clock.setFixedTime(now);
    const row = page.locator('[data-task="t-older"] .task-link');
    holds.items.set('t-older', { once: true, promise: pending.promise });
    const started = page.waitForRequest(req => req.url().endsWith('/t-older/items'));
    await row.hover();
    const request = await started;
    await row.click();
    await expect(row).toHaveAttribute('aria-current', 'page');
    await page.clock.setFixedTime(now + 3200);
    await row.click();
    pending.resolve();
    assert.ok(await request.response(), 'reselecting must preserve the foreground request');
    await expect(page.getByText('Theorem 4 checked.')).toBeVisible();
    assert.equal(log.items.filter(entry => entry.id === 't-older').length, 1);
  } finally {
    pending.resolve();
    await context.close();
  }
}

async function checkDelayedTimeline(changed = false) {
  const { context, page, snapshot, itemsByTask, holds, log } = await setupFixture({
    runningTaskId: changed ? 't-older' : undefined,
  });
  const pending = Promise.withResolvers();
  try {
    await page.clock.setFixedTime(now);
    const row = page.locator('[data-task="t-older"] .task-link');
    const old = itemsByTask['t-older'];
    holds.items.set('t-older', { once: true, promise: pending.promise, response: old });
    await row.hover();
    await expect.poll(() => holds.items.has('t-older')).toBe(false);
    itemsByTask['t-older'] = { revision: 'rev-old-2', items: [{ ...old.items[0], text: 'New theorem reply.' }] };
    if (changed) {
      const task = snapshot.tasks.find(task => task.id === 't-older');
      Object.assign(task, { updatedAt: now, status: 'reviewing', title: 'Theorem complete' });
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await expect(row.locator('.task-title')).toHaveText(task.title);
      // Past the reorder guard but still within the hover freshness window.
      await page.clock.setFixedTime(now + 600);
    } else {
      await page.clock.setFixedTime(now + 3500);
    }
    await row.click();
    await expect(row).toHaveAttribute('aria-current', 'page');
    await expect(page.getByText('New theorem reply.')).toBeVisible();
    assert.ok(log.items.filter(request => request.id === 't-older').length >= 2);
    pending.resolve();
    await afterRender(page);
    await expect(page.getByText('New theorem reply.')).toBeVisible();
  } finally {
    pending.resolve();
    await context.close();
  }
}

async function checkNotesBeforeTimeline() {
  const { context, page, holds, log } = await setupFixture();
  const pending = Promise.withResolvers();
  try {
    await page.clock.setFixedTime(now);
    const row = page.locator('[data-task="t-notes"] .task-link');
    const toggle = page.locator('.note-return-toggle');
    await row.press('Enter');
    await expect(toggle).toHaveAccessibleName('Note 1 · Return to manuscript');
    await page.locator('[data-task="t-top"] .task-link').press('Enter');
    await expect(page.getByText('Abstract tightened.')).toBeVisible();
    await afterRender(page);
    const beforeHover = log.noteResults.length;
    await page.clock.setFixedTime(now + 3500);
    holds.items.set('t-notes', { once: true, promise: pending.promise });
    await row.hover();
    await expect.poll(() => holds.items.has('t-notes')).toBe(false);
    await row.click();
    await expect(toggle).toHaveAccessibleName('Note 1 · Return to manuscript');
    assert.equal(log.noteResults.length, beforeHover + 1);
    const timeline = page.waitForResponse(res => res.url().endsWith('/t-notes/items?since=rev-notes-1'));
    await page.clock.setFixedTime(now + 3700);
    pending.resolve();
    await (await timeline).finished();
    await afterRender(page);
    assert.equal(log.noteResults.length, beforeHover + 1, 'unchanged timeline must not repeat the foreground notes read');
  } finally {
    pending.resolve();
    await context.close();
  }
}

async function checkExpiredNotes(hoverAgain) {
  const { context, page, note, log } = await setupFixture();
  await page.clock.setFixedTime(now);
  const row = page.locator('[data-task="t-notes"]');
  const response = page.waitForResponse(res => res.url().endsWith('/t-notes/note-results'));
  await row.hover();
  await (await response).finished();
  await afterRender(page);
  await page.mouse.move(700, 400);
  // A different session returned the annotation without updating the task.
  note.returned = true;
  note.undoReturnAt = now;
  await page.clock.setFixedTime(now + 3001);
  if (hoverAgain) {
    await row.hover();
    await expect.poll(() => log.noteResults.length).toBe(2);
    await row.locator('.task-link').click();
  } else {
    // Keyboard selection bypasses speculative pointer reads.
    await row.locator('.task-link').press('Enter');
  }
  await expect(page.locator('.note-return-toggle')).toHaveAccessibleName('Note 1 · Undo return to manuscript');
  assert.equal(log.noteResults.length, 2);
  await context.close();
}

function secondaryChat(id, running = false) {
  return setupFixture({
    runningTaskId: running ? id : undefined,
    viewport: { width: 1500, height: 900 },
    panels: { groups: [
      { id: 'g1', dock: 'right', tabs: ['new', 'chat:t-top'], selected: 'chat:t-top' },
      { id: 'g2', dock: 'left', tabs: ['chat:' + id], selected: 'chat:' + id },
    ], sizes: {} },
  });
}

async function checkNoteMutation(pendingRead) {
  const { context, page, snapshot, holds, log, note } = await secondaryChat('t-notes');
  const toggle = page.locator('[data-pane="chat:t-notes"] .note-return-toggle');
  await expect(toggle).toHaveAccessibleName('Note 1 · Return to manuscript');
  await page.clock.setFixedTime(now);
  const pending = Promise.withResolvers();
  try {
    if (pendingRead) {
      holds.notes = pending.promise;
      snapshot.tasks.find(task => task.id === 't-notes').updatedAt++;
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await expect.poll(() => log.noteResults.length).toBe(2);
      holds.notes = null;
    } else {
      const completed = page.waitForResponse(res => res.url().endsWith('/t-notes/note-results'));
      await page.locator('[data-task="t-notes"]').hover();
      await (await completed).finished();
      await afterRender(page);
    }
    assert.equal(log.noteResults.length, 2);
    const fresh = page.waitForResponse(res => res.url().endsWith('/t-notes/note-results'));
    await toggle.click();
    await (await fresh).finished();
    assert.equal(note.returned, true);
    assert.equal(log.noteResults.length, 3);
  } finally {
    pending.resolve();
  }
  await afterRender(page);
  await expect(toggle).toHaveAccessibleName('Note 1 · Undo return to manuscript');
  await context.close();
}

async function checkSelectDuringReturn(pendingRead, failure) {
  const failRefresh = failure === 'refresh';
  const { context, page, holds, log } = await secondaryChat('t-notes');
  const toggle = page.locator('[data-pane="chat:t-notes"] .note-return-toggle');
  const post = Promise.withResolvers(), before = Promise.withResolvers(), after = Promise.withResolvers();
  holds.returnNote = post.promise;
  try {
    await expect(toggle).toHaveAccessibleName('Note 1 · Return to manuscript');
    const started = page.waitForRequest(req => req.url().endsWith('/notes/note-1/return'));
    await toggle.click();
    await started;
    if (pendingRead) holds.notes = before.promise;
    const completed = !pendingRead && page.waitForResponse(res => res.url().endsWith('/t-notes/note-results'));
    const row = page.locator('[data-task="t-notes"]');
    await row.locator('.task-link').press('Enter');
    await expect(row).toHaveClass(/\bactive\b/);
    await expect.poll(() => log.noteResults.length).toBe(2);
    if (completed) await (await completed).finished();
    await afterRender(page);
    await expect(toggle).toHaveAccessibleName('Note 1 · Return to manuscript');
    await expect(toggle).toHaveAttribute('aria-busy', 'true');
    await expect(toggle).toHaveAttribute('aria-disabled', 'true');
    await toggle.press('Enter');
    assert.equal(log.returns, 1);
    if (failure === 'post') {
      const error = page.locator('[data-pane="chat:t-notes"] .note-return-error[role="alert"]');
      post.resolve('fail');
      await expect(toggle).toBeEnabled();
      await expect(error).toHaveText('Retry the return.');
      await expect(error).toBeVisible();
      holds.returnNote = after.promise;
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-busy', 'true');
      await expect(error).toHaveCount(0);
      after.resolve();
      await expect(toggle).toHaveAccessibleName('Note 1 · Undo return to manuscript');
      await expect(error).toHaveCount(0);
      assert.equal(log.returns, 2);
      return;
    }
    holds.notes = after.promise;
    post.resolve();
    await expect.poll(() => log.noteResults.length).toBe(3);
    before.resolve();
    await afterRender(page);
    await expect(toggle).toBeVisible();
    await expect(page.locator('.note-result-retry')).toHaveCount(0);
    await expect(toggle).toHaveAccessibleName('Note 1 · Undo return to manuscript');
    await expect(toggle).toBeEnabled();
    const refreshed = page.waitForResponse(res => res.url().endsWith('/t-notes/note-results'));
    const retry = failRefresh && page.waitForResponse(res => res.url().endsWith('/t-notes/note-results') && res.ok());
    holds.notes = null;
    after.resolve(failRefresh ? 'fail' : undefined);
    assert.equal((await refreshed).status(), failRefresh ? 503 : 200);
    if (failRefresh) {
      await afterRender(page);
      await expect(toggle).toHaveAccessibleName('Note 1 · Undo return to manuscript');
      await (await retry).finished();
      await afterRender(page);
      assert.equal(log.noteResults.length, 4);
    }
    await expect(toggle).toHaveAccessibleName('Note 1 · Undo return to manuscript');
    assert.equal(log.returns, 1);
  } finally {
    post.resolve();
    before.resolve();
    after.resolve();
    await context.close();
  }
}

async function checkConcurrentReturn(getFirst, delayedHover) {
  const { context, page, holds, note, log, snapshot } = await secondaryChat('t-notes');
  const toggle = page.locator('[data-pane="chat:t-notes"] .note-return-toggle');
  const error = page.locator('.note-return-error[role="alert"]');
  const post = Promise.withResolvers(), get = Promise.withResolvers();
  const timeline = Promise.withResolvers(), selection = Promise.withResolvers();
  holds.returnNote = post.promise;
  try {
    await expect(toggle).toHaveAccessibleName('Note 1 · Return to manuscript');
    await toggle.click();
    await expect.poll(() => log.returns).toBe(1);
    // Another session completes the Return before the primary chat reads it.
    note.returned = true;
    const confirmedAt = now - 1234;
    note.undoReturnAt = confirmedAt;
    const row = page.locator('[data-task="t-notes"]');
    if (delayedHover) {
      holds.items.set('t-notes', {
        once: true, promise: timeline.promise,
        response: { partial: true, revision: 'rev-notes-2', items: [
          { id: 'late', taskId: 't-notes', type: 'assistant', text: 'Delayed timeline arrived.', createdAt: now },
        ] },
      });
      await row.hover();
      await expect.poll(() => holds.items.has('t-notes')).toBe(false);
      holds.notes = selection.promise;
      await row.locator('.task-link').click();
      await expect(row).toHaveClass(/\bactive\b/);
      await expect.poll(() => log.noteResults.length).toBe(2);
      holds.notes = get.promise;
      snapshot.tasks.find(task => task.id === 't-notes').updatedAt++;
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await expect.poll(() => log.noteResults.length).toBe(3);
      timeline.resolve();
      await expect(page.getByText('Delayed timeline arrived.')).toBeVisible();
    } else {
      holds.notes = get.promise;
      await row.locator('.task-link').press('Enter');
      await expect.poll(() => log.noteResults.length).toBe(2);
    }
    await expect(toggle).toHaveAttribute('aria-busy', 'true');
    if (getFirst) {
      get.resolve();
      await expect(toggle).toHaveAccessibleName('Note 1 · Undo return to manuscript');
      await expect(toggle).toHaveAttribute('aria-busy', 'true');
      post.resolve('fail');
    } else {
      post.resolve('fail');
      await expect(error).toHaveText('Retry the return.');
      get.resolve();
    }
    await expect(toggle).toBeEnabled();
    await expect(toggle).toHaveAccessibleName('Note 1 · Undo return to manuscript');
    await expect(error).toHaveCount(0);
    assert.equal(log.noteResults.length, delayedHover ? 3 : 2, 'late hover must not start a competing GET');
    await toggle.click();
    await expect.poll(() => log.undoReturns).toEqual([{ createdAt: confirmedAt }]);
    await expect(toggle).toHaveAccessibleName('Note 1 · Return to manuscript');
    assert.equal(log.returns, 1);
  } finally {
    timeline.resolve();
    selection.resolve();
    post.resolve();
    get.resolve();
    await context.close();
  }
}

async function checkFailedIncrementalPrefetch() {
  const { context, page, holds, itemsByTask } = await setupFixture();
  const row = page.locator('[data-task="t-top"]');
  const retry = page.getByRole('button', { name: 'Retry conversation' });
  const failed = () => page.waitForResponse(res => res.url().endsWith('/t-top/items?since=rev-top-1') && res.status() === 503);
  const pending = Promise.withResolvers();
  try {
    await expect(page.getByText('Abstract tightened.')).toBeVisible();
    await page.locator('[data-task="t-older"] .task-link').press('Enter');
    await expect(page.getByText('Theorem 4 checked.')).toBeVisible();
    itemsByTask['t-top'].revision = 'rev-top-2';
    itemsByTask['t-top'].items[0].text = 'Updated abstract.';
    holds.items.set('t-top', { fail: true });
    const hover = failed();
    await row.hover();
    await (await hover).finished();
    await afterRender(page);
    await expect(page.getByText('Timeline unavailable')).toHaveCount(0);
    await expect(retry).toHaveCount(0);
    await expect(page.getByText('Theorem 4 checked.')).toBeVisible();

    holds.items.set('t-top', { once: true, fail: true, promise: pending.promise });
    const selected = failed();
    await row.locator('.task-link').click();
    await expect(row).toHaveClass(/\bactive\b/);
    await expect(page.getByText('Abstract tightened.')).toBeVisible();
    pending.resolve();
    await (await selected).finished();
    await expect(page.locator('.conversation-error[role="alert"]')).toContainText('Timeline unavailable');
    await expect(retry).toBeVisible();
    await retry.click();
    await expect(page.getByText('Updated abstract.')).toBeVisible();
    await expect(page.locator('.conversation-error')).toHaveCount(0);
  } finally {
    pending.resolve();
    await context.close();
  }
}

async function checkPartialRace(hoverFirst, finalFirst, { failRecovery = false, selectDuringRecovery = false } = {}) {
  const { context, page, snapshot, holds, itemsByTask, log } = await secondaryChat('t-older');
  const chat = page.locator('[data-pane="chat:t-older"]');
  await expect(chat.getByText('Theorem 4 checked.')).toBeVisible();
  const initial = itemsByTask['t-older'];
  const interim = { id: 'reply', taskId: 't-older', type: 'assistant', text: 'Interim reply.', createdAt: now };
  const final = { ...interim, text: 'Final reply.' };
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  const recovery = Promise.withResolvers(), retry = Promise.withResolvers(), selected = Promise.withResolvers();
  const reads = () => log.items.filter(entry => entry.id === 't-older');
  try {
    for (const [index, gate] of gates.entries()) {
      holds.items.set('t-older', {
        once: true, promise: gate.promise,
        response: { partial: true, revision: 'rev-old-' + (index + 2), items: [index ? final : interim] },
      });
      if ((index === 0) === hoverFirst) {
        await page.locator('[data-task="t-older"]').hover();
      } else {
        snapshot.tasks.find(task => task.id === 't-older').updatedAt++;
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
      }
      await expect.poll(() => holds.items.has('t-older')).toBe(false);
    }
    assert.deepEqual(reads().map(entry => entry.since), ['', initial.revision, initial.revision]);
    itemsByTask['t-older'] = { revision: 'rev-old-3', items: [...initial.items, final] };
    gates[finalFirst ? 1 : 0].resolve();
    await expect(chat.getByText(finalFirst ? final.text : interim.text)).toBeVisible();
    holds.items.set('t-older', { once: true, promise: recovery.promise, fail: failRecovery });
    gates[finalFirst ? 0 : 1].resolve();
    await expect.poll(() => holds.items.has('t-older')).toBe(false);
    if (!hoverFirst && !finalFirst) {
      // The hover delivered rev 3 last. Leave beyond the grace period while
      // the mounted secondary chat is still waiting for its full snapshot.
      await page.mouse.move(700, 400);
      await page.waitForTimeout(1650);
      await expect(chat.getByText(interim.text)).toBeVisible();
    }
    if (selectDuringRecovery) {
      holds.items.set('t-older', {
        once: true, promise: selected.promise,
        response: failRecovery
          ? { partial: true, revision: 'rev-old-2', items: [] }
          : { partial: true, revision: 'rev-old-3', items: [final] },
      });
      const row = page.locator('[data-task="t-older"]');
      await row.locator('.task-link').press('Enter');
      await expect(row).toHaveClass(/\bactive\b/);
      await expect.poll(() => reads().at(-1).since).toBe('rev-old-2');
      await expect(chat.getByText(interim.text)).toBeVisible();
    }
    const resync = page.waitForResponse(res => res.url().endsWith('/t-older/items'));
    if (failRecovery) holds.items.set('t-older', { once: true, promise: retry.promise });
    recovery.resolve();
    const response = await resync;
    assert.equal(response.status(), failRecovery ? 503 : 200);
    await response.finished();
    if (failRecovery) {
      const button = chat.getByRole('button', { name: 'Retry conversation' });
      await expect(button).toBeVisible();
      if (selectDuringRecovery) {
        // An in-flight incremental confirmation cannot repair a failed full read.
        const incremental = page.waitForResponse(res => res.url().endsWith('/t-older/items?since=rev-old-2'));
        selected.resolve();
        await (await incremental).finished();
        await afterRender(page);
        await expect(chat.locator('.conversation-error')).toContainText('Timeline unavailable');
        await button.click();
      }
      await expect.poll(() => reads().length, { timeout: 8000 }).toBe(selectDuringRecovery ? 6 : 5);
      assert.equal(reads().at(-1).since, '', 'retry must fetch an authoritative snapshot');
      await expect(button).toBeVisible();
      retry.resolve();
    }
    await afterRender(page);
    assert.equal(reads()[3].since, '', 'conflicting deltas require a full resync');
    if (selectDuringRecovery && !failRecovery) {
      // The full snapshot must reach the selected pane before its own read finishes.
      await expect(chat.getByText(final.text)).toBeVisible();
      const incremental = page.waitForResponse(res => res.url().endsWith('/t-older/items?since=rev-old-2'));
      selected.resolve();
      await (await incremental).finished();
      await afterRender(page);
      const poll = page.waitForResponse(res => res.url().endsWith('/t-older/items?since=rev-old-3'));
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await (await poll).finished();
      await afterRender(page);
    } else {
      assert.equal(reads().length, 4 + Number(failRecovery) + Number(selectDuringRecovery));
      assert.equal(reads().at(-1).since, '');
    }
    await expect(chat.getByText(final.text)).toBeVisible();
    await expect(chat.getByText(interim.text)).toHaveCount(0);
    await expect(chat.locator('.conversation-error')).toHaveCount(0);
    await expect(chat.getByText('Theorem 4 checked.')).toBeVisible();
  } finally {
    recovery.resolve();
    selected.resolve();
    retry.resolve();
    for (const gate of gates) gate.resolve();
    await context.close();
  }
}

async function checkArchiveDuringRename() {
  const { context, page, holds, log } = await setupFixture();
  const pending = Promise.withResolvers();
  holds.archive = pending.promise;
  const input = page.locator('[data-task="t-notes"] .task-rename input');
  try {
    await page.locator('[data-task="t-older"] .more-button').click();
    await page.getByRole('menuitem', { name: 'Archive task', exact: true }).click();
    await expect.poll(() => log.archives.length).toBe(1);
    await page.locator('[data-task="t-notes"] .more-button').click();
    await page.getByRole('menuitem', { name: 'Rename…', exact: true }).click();
    await input.fill('Half typed');
  } finally {
    pending.resolve();
  }
  await expect(page.locator('.sidebar-undo-button')).toBeVisible();
  await afterRender(page);
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('Half typed');
  assert.deepEqual(log.renames, []);
  await context.close();
}

async function startComposingRename(page, context, id) {
  const cdp = await context.newCDPSession(page);
  const row = page.locator(`[data-task="${id}"]`);
  const input = row.locator('.task-rename input');
  await row.locator('.more-button').click();
  await page.getByRole('menuitem', { name: 'Rename…', exact: true }).click();
  await input.fill('Halfway');
  await cdp.send('Input.imeSetComposition', { text: '你好', selectionStart: 2, selectionEnd: 2 });
  await expect(input).toHaveValue('Halfway你好');
  return { cdp, row, input };
}

async function checkDeferredPin(key) {
  const { page, context, snapshot, log } = await setupFixture({ bumpRenameTimestamp: true });
  try {
    await page.clock.setFixedTime(now);
    const { input, cdp } = await startComposingRename(page, context, 't-top');
    const rows = page.locator('.task-row');
    snapshot.pinnedTaskIds.push('t-pointerdown');
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    const pin = rows.nth(1).locator('.task-pin');
    await expect(pin).toHaveAttribute('aria-pressed', 'true');
    await expect(input).toBeFocused();
    await pin.hover();
    const box = await pin.boundingBox();
    assert.ok(box);
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    await cdp.send('Input.insertText', { text: '您好' });
    await page.keyboard.press(key);
    await expect(rows.first()).toHaveAttribute('data-task', 't-pointerdown');
    await page.waitForFunction(({ x, y }) =>
      document.elementFromPoint(x, y)?.closest('.task-pin')?.closest('.task-row')?.dataset.task === 't-top', { x, y });
    await page.clock.setFixedTime(now + 100);
    await page.mouse.click(x, y);
    await afterRender(page);
    assert.deepEqual(log.pins, [], key + ' must guard the replacement Pin');
    await expect(page.locator('.task-list')).toHaveAttribute('data-shift-guarded', 'true');
    await expect.poll(() => log.renames).toEqual(key === 'Enter' ? [{ id: 't-top', title: 'Halfway您好' }] : []);
    await page.clock.setFixedTime(now + 550);
    await page.mouse.click(x, y);
    await expect.poll(() => log.pins).toEqual([{ id: 't-top', pinned: true }]);
  } finally {
    await context.close();
  }
}

async function checkSelectedArchiveDuringRename(key) {
  const { page, context, snapshot, log } = await setupFixture();
  try {
    const { input, cdp } = await startComposingRename(page, context, 't-pointerdown');
    snapshot.tasks.find(task => task.id === 't-top').archivedAt = now;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    const selected = page.locator('[data-task="t-top"]');
    await expect(selected).toHaveCount(0);
    await afterRender(page);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('Halfway你好');
    await cdp.send('Input.insertText', { text: '您好' });
    await expect(input).toHaveValue('Halfway您好');
    await page.keyboard.press(key);
    await expect(page.locator('.archive-toggle')).toHaveAttribute('aria-pressed', 'true');
    await expect(selected).toHaveClass(/\bactive\b/);
    await expect(page.locator('.task-search input')).toBeFocused();
    await expect.poll(() => log.renames).toEqual(key === 'Enter' ? [{ id: 't-pointerdown', title: 'Halfway您好' }] : []);
  } finally {
    await context.close();
  }
}

async function checkArchiveViewSwitch(fromArchived, action) {
  const archived = fromArchived ? ['t-top', 't-extra-1', 't-extra-2'] : ['t-pointerdown', 't-notes', 't-older'];
  const { page, context, snapshot, log } = await setupFixture({ extraTasks: 2, archived });
  try {
    await page.clock.setFixedTime(now);
    const toggle = page.locator('.archive-toggle');
    const list = page.locator('.task-list');
    const target = page.locator('[data-task="t-pointerdown"]');
    if (action === 'toggle') {
      await toggle.click();
      await target.locator('.task-link').click();
      await expect(target).toHaveClass(/\bactive\b/);
      await expect(list).not.toHaveAttribute('data-shift-guarded', 'true');
      return;
    }

    const rename = action !== 'immediate' && await startComposingRename(page, context, 't-extra-2');
    const refresh = async () => {
      snapshot.tasks.find(task => task.id === 't-top').archivedAt = fromArchived ? undefined : now;
      // Keep the replacement action in the slot under the pointer.
      if (rename) snapshot.tasks.find(task => task.id === 't-pointerdown').updatedAt = now;
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
    };
    if (rename) {
      await refresh();
      await expect(page.locator('[data-task="t-top"]')).toHaveCount(0);
      await expect(rename.input).toBeFocused();
      // Let any guard for the earlier removal expire before leaving the editor.
      await page.clock.setFixedTime(now + 1000);
      if (['click', 'reenter', 'outside'].includes(action)) {
        await rename.cdp.send('Input.insertText', { text: '您好' });
        if (action === 'click') {
          await toggle.click();
        } else {
          await toggle.hover();
          await page.mouse.down();
          await page.mouse.move(600, 400);
          if (action === 'reenter') await toggle.hover();
          await page.mouse.up();
        }
        await expect(rename.input).toHaveCount(0);
        await expect(toggle).toHaveAttribute('aria-pressed', String(!fromArchived));
        await page.clock.setFixedTime(now + 1040);
        if (action === 'outside') {
          // Blur applied the refresh, but no explicit click reset the guard.
          await afterRender(page);
          await expect(list).toHaveAttribute('data-shift-guarded', 'true');
          // A later click without another pointerdown must not inherit that press.
          await toggle.dispatchEvent('click', { detail: 1 });
          await expect(toggle).toHaveAttribute('aria-pressed', String(fromArchived));
          return;
        }
        await target.locator('.task-link').click();
        await expect(target).toHaveClass(/\bactive\b/);
        await expect(list).not.toHaveAttribute('data-shift-guarded', 'true');
        await expect.poll(() => log.renames).toEqual([{ id: 't-extra-2', title: 'Halfway您好' }]);
        await toggle.press('Enter');
        await expect(toggle).toHaveAttribute('aria-pressed', String(fromArchived));
        await toggle.press('Space');
        await expect(toggle).toHaveAttribute('aria-pressed', String(!fromArchived));
        return;
      }
    }
    const before = page.locator('[data-task="t-extra-1"]');
    const box = await before.locator('.more-button').boundingBox();
    assert.ok(box);
    // The desktop Pin is one control to the left of More.
    const x = fromArchived ? box.x - box.width / 2 - 2 : box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    assert.ok(await before.evaluate(row => row.matches(':hover')));
    if (rename) {
      await rename.cdp.send('Input.insertText', { text: '您好' });
      await page.keyboard.press(action);
    } else {
      await refresh();
    }
    await expect(toggle).toHaveAttribute('aria-pressed', String(!fromArchived));
    const control = fromArchived ? '.task-pin' : '.more-button';
    await page.waitForFunction(({ x, y, control }) =>
      document.elementFromPoint(x, y)?.closest(control)?.closest('.task-row')?.dataset.task === 't-pointerdown', { x, y, control });
    const start = now + (rename ? 1000 : 0);
    await page.clock.setFixedTime(start + 100);
    await page.mouse.down();
    await page.mouse.up();
    await afterRender(page);
    assert.deepEqual(log.pins, [], 'a stationary pointer must not pin the replacement task');
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(list).toHaveAttribute('data-shift-guarded', 'true');
    await expect.poll(() => log.renames).toEqual(action === 'Enter' ? [{ id: 't-extra-2', title: 'Halfway您好' }] : []);
    await page.clock.setFixedTime(start + 550);
    await page.mouse.click(x, y);
    if (fromArchived) await expect.poll(() => log.pins).toEqual([{ id: 't-pointerdown', pinned: true }]);
    else await expect(page.getByRole('menuitem', { name: 'Restore task' })).toBeVisible();
  } finally {
    await context.close();
  }
}

async function checkDelayedArchiveNavigation(undo) {
  const { page, context, holds, log } = await setupFixture({ extraTasks: 2, archived: ['t-notes', 't-older', 't-extra-2'] });
  const pending = Promise.withResolvers();
  try {
    await page.clock.setFixedTime(now);
    const toggle = page.locator('.archive-toggle');
    const notice = page.locator('.sidebar-undo-notice');
    if (undo) {
      await archiveTask(page, 't-top');
      await expect(notice).toBeVisible();
    }
    const pin = await page.locator('.task-row').nth(1).locator('.task-pin').boundingBox();
    assert.ok(pin);
    holds.archive = pending.promise;
    if (undo) await notice.locator('.sidebar-undo-button').click();
    else await archiveTask(page, 't-pointerdown');
    await expect.poll(() => log.archives.at(-1)).toEqual({ id: undo ? 't-top' : 't-pointerdown', archived: !undo });
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    const x = pin.x + pin.width / 2, y = pin.y + pin.height / 2;
    await page.mouse.move(x, y);
    const underPointer = () => page.evaluate(({ x, y }) =>
      document.elementFromPoint(x, y)?.closest('.task-link')?.closest('.task-row')?.dataset.task, { x, y });
    assert.equal(await underPointer(), undo ? 't-notes' : 't-older');
    pending.resolve();
    await expect(notice).toHaveCount(undo ? 0 : 1);
    await afterRender(page);
    await page.clock.setFixedTime(now + 100);
    await page.mouse.click(x, y);
    await afterRender(page);
    assert.deepEqual(log.pins, [], 'a delayed save must not put a Pin under the pointer');
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.task-row.active')).toHaveCount(0);
    assert.equal(await underPointer(), undo ? 't-older' : 't-notes');
    await expect(page.locator('.task-list')).toHaveAttribute('data-shift-guarded', 'true');
  } finally {
    pending.resolve();
    await context.close();
  }
}

async function checkOfflinePromotion() {
  const { page, context, holds, log } = await setupFixture();
  const pending = Promise.withResolvers();
  try {
    const row = page.locator('[data-task="t-pointerdown"]');
    const reads = () => log.items.filter(entry => entry.id === 't-pointerdown');
    holds.items.set('t-pointerdown', { once: true, promise: pending.promise });
    await row.hover();
    await expect.poll(() => reads().length).toBe(1);
    await row.locator('.task-link').click();
    await expect(row).toHaveClass(/\bactive\b/);
    await afterRender(page);
    const aborted = page.waitForEvent('requestfailed', request => new URL(request.url()).pathname === '/api/tasks/t-pointerdown/items');
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
      window.dispatchEvent(new Event('offline'));
    });
    await aborted;
    pending.resolve();
    await afterRender(page);
    assert.equal(reads().length, 1, 'cancelling a promoted hover must not start a fallback read offline');
    await expect(page.getByRole('button', { name: 'Retry conversation' })).toHaveCount(0);
    await page.evaluate(() => {
      delete navigator.onLine;
      window.dispatchEvent(new Event('online'));
    });
    await expect(page.getByText('Appendix table verified.')).toBeVisible();
  } finally {
    pending.resolve();
    await context.close();
  }
}

async function checkOfflineRefresh() {
  const { page, context, log } = await setupFixture();
  const pending = Promise.withResolvers();
  try {
    await expect(page.getByText('Abstract tightened.')).toBeVisible();
    await page.route('**/api/state*', async route => {
      await pending.promise;
      await route.fallback();
    }, { times: 1 });
    const started = page.waitForRequest(request => new URL(request.url()).pathname === '/api/state');
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await started;
    const before = log.items.length;
    const aborted = page.waitForEvent('requestfailed', request => new URL(request.url()).pathname === '/api/state');
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
      window.dispatchEvent(new Event('offline'));
    });
    pending.resolve();
    await aborted;
    await afterRender(page);
    assert.deepEqual(log.items.slice(before).filter(entry => entry.id === 't-top'), [], 'cancelled state poll must not restart the selected timeline offline');
    await page.evaluate(() => {
      delete navigator.onLine;
      window.dispatchEvent(new Event('online'));
    });
    await expect.poll(() => log.items.slice(before).some(entry => entry.id === 't-top' && entry.since === 'rev-top-1')).toBe(true);
  } finally {
    pending.resolve();
    await context.close();
  }
}

async function checkPollFirstRestore() {
  const { page, context, holds, log } = await setupFixture({ extraTasks: 2, archived: ['t-top', 't-extra-1', 't-extra-2'] });
  const response = Promise.withResolvers();
  try {
    await page.clock.setFixedTime(now);
    holds.afterCommit = response.promise;
    await page.locator('[data-task="t-top"] .more-button').click();
    await page.getByRole('menuitem', { name: 'Restore task' }).click();
    await expect.poll(() => log.archives).toEqual([{ id: 't-top', archived: false }]);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    const target = page.locator('[data-task="t-pointerdown"]');
    await target.locator('.task-link').click();
    await expect(target).toHaveClass(/\bactive\b/);
    await expect(page.locator('.task-list')).not.toHaveAttribute('data-shift-guarded', 'true');
  } finally {
    response.resolve();
    await context.close();
  }
}

async function checkInvalidatedUndo(mobile, restore, moveFocus = false) {
  const { page, context, snapshot } = await setupFixture(mobile
    ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, controlledClock: true }
    : {});
  try {
    if (mobile) {
      await page.getByRole('button', { name: 'Show task list' }).tap();
      // Hold the original Archive focus frame until Undo has disappeared.
      await page.clock.pauseAt(now + min);
    }
    await archiveTask(page, 't-pointerdown');
    const notice = page.locator('.sidebar-undo-notice');
    const button = notice.getByRole('button', { name: restore ? 'Undo' : 'Dismiss' });
    await button.focus();
    await expect(button).toBeFocused();
    if (moveFocus) await notice.evaluate(el => {
      const observer = new MutationObserver(() => {
        if (el.isConnected) return;
        observer.disconnect();
        document.querySelector('.archive-toggle').focus();
      });
      observer.observe(el.parentElement, { childList: true });
    });
    if (restore) snapshot.tasks.find(task => task.id === 't-pointerdown').archivedAt = undefined;
    else snapshot.tasks = snapshot.tasks.filter(task => task.id !== 't-pointerdown');
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(notice).toHaveCount(0);
    if (mobile) await page.clock.runFor(32);
    else await afterRender(page);
    const fallback = restore ? '[data-task="t-pointerdown"] .task-link' : '.task-search input';
    await expect(page.locator(moveFocus ? '.archive-toggle' : fallback)).toBeFocused();
    if (mobile) {
      await page.keyboard.press('Escape');
      await expect(page.locator('#task-sidebar')).toBeHidden();
    }
  } finally {
    await context.close();
  }
}

async function checkFilteredMobileRename() {
  const { page, context, log } = await setupFixture({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  try {
    await page.getByRole('button', { name: 'Show task list' }).tap();
    const search = page.locator('.task-search input');
    await search.fill('appendix');
    await page.locator('[data-task="t-pointerdown"] .more-button').tap();
    await page.getByRole('menuitem', { name: 'Rename…', exact: true }).tap();
    await page.locator('.task-rename input').fill('New name');
    await page.keyboard.press('Enter');
    await expect(page.locator('.task-row')).toHaveCount(0);
    await expect(search).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(search).toHaveValue('');
    await page.keyboard.press('Escape');
    await expect(page.locator('#task-sidebar')).toBeHidden();
    assert.deepEqual(log.renames, [{ id: 't-pointerdown', title: 'New name' }]);
  } finally {
    await context.close();
  }
}

async function checkRenameReorder(key) {
  const { page, context, snapshot, log } = await setupFixture();
  try {
    const rows = page.locator('.task-row');
    const { cdp, row, input } = await startComposingRename(page, context, 't-pointerdown');

    // Wait for the changed title to prove the refresh reached React during conversion.
    const older = snapshot.tasks.find(task => task.id === 't-older');
    older.updatedAt = now;
    older.title = 'Updated during conversion';
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(page.locator('[data-task="t-older"] .task-title')).toHaveText(older.title);
    await expect(rows.nth(1)).toHaveAttribute('data-task', 't-pointerdown');
    await expect(input).toBeFocused();
    await cdp.send('Input.insertText', { text: '您好' });
    await expect(input).toHaveValue('Halfway您好');
    await page.keyboard.press(key);
    await expect(input).toHaveCount(0);
    await expect(rows.first()).toHaveAttribute('data-task', 't-older');
    await expect(row.locator('.task-link')).toBeFocused();
    await page.locator('.task-search input').click();
    await afterRender(page);
    await expect(row.locator('.task-title')).toHaveText(key === 'Enter' ? 'Halfway您好' : 'Audit appendix table formatting');
    if (key === 'Enter') await expect.poll(() => log.renames.length).toBe(1);
    assert.deepEqual(log.renames, key === 'Enter' ? [{ id: 't-pointerdown', title: 'Halfway您好' }] : []);
  } finally {
    await context.close();
  }
}

async function checkRemovedRename(kind) {
  const { page, context, snapshot, log } = await setupFixture();
  try {
    const row = page.locator('[data-task="t-pointerdown"]');
    await row.locator('.more-button').click();
    await page.getByRole('menuitem', { name: 'Rename…', exact: true }).click();
    await row.locator('.task-rename input').fill('Unfinished');
    const target = snapshot.tasks.find(task => task.id === 't-pointerdown');
    if (kind === 'archive') target.archivedAt = now;
    else snapshot.tasks = snapshot.tasks.filter(task => task !== target);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(row).toHaveCount(0);
    await expect(page.locator('.task-search input')).toBeFocused();
    snapshot.tasks.find(task => task.id === 't-older').updatedAt = now;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(page.locator('.task-row').first()).toHaveAttribute('data-task', 't-older');
    assert.deepEqual(log.renames, []);
  } finally {
    await context.close();
  }
}

async function checkMobileComposition({ page, context, log }) {
  const cdp = await context.newCDPSession(page);
  const compose = text => cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
  const rename = page.locator('.task-rename input');
  const search = page.locator('.task-search input');
  await page.locator('[data-task="t-top"] .more-button').tap();
  await page.getByRole('menuitem', { name: 'Rename…', exact: true }).tap();
  for (const input of [rename, search]) {
    await input.focus();
    await compose('仮名');
    await expect(input).toHaveValue('仮名');
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 229 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 229 });
    await afterRender(page);
    await expect(page.locator('#task-sidebar')).toHaveClass(/is-open/);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('仮名');
    await compose('');
    if (input === rename) await input.press('Escape');
  }
  assert.deepEqual(log.renames, []);
  await search.fill('');
  await cdp.detach();
}

async function checkSecondaryChatAcrossSelections() {
  const { context, page, snapshot, holds, log } = await secondaryChat('t-older');
  const chat = page.locator('[data-pane="chat:t-older"]');
  const reads = () => log.items.filter(entry => entry.id === 't-older').map(entry => entry.since);
  const pending = Promise.withResolvers();
  async function selectPrimary(id) {
    const row = page.locator(`[data-task="${id}"]`);
    await row.locator('.task-link').press('Enter');
    await expect(row).toHaveClass(/\bactive\b/);
    await expect(page.locator(`[data-pane="chat:${id}"]`)).toBeVisible();
    await afterRender(page);
    await expect(chat.getByText('Theorem 4 checked.')).toBeVisible();
  }
  try {
    await expect(chat.getByText('Theorem 4 checked.')).toBeVisible();
    for (const id of ['t-pointerdown', 't-notes', 't-top']) await selectPrimary(id);
    assert.deepEqual(reads(), [''], 'switching primary chats must not refresh an unchanged secondary chat');

    // Only the original update can deliver the final reply. A restart would fail.
    holds.items.set('t-older', {
      once: true, promise: pending.promise,
      response: { partial: true, revision: 'rev-old-2', items: [
        { id: 'final', taskId: 't-older', type: 'assistant', text: 'Final reply.', createdAt: now },
      ] },
    });
    snapshot.tasks.find(task => task.id === 't-older').updatedAt++;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect.poll(() => holds.items.has('t-older')).toBe(false);
    holds.items.set('t-older', { fail: true });
    await selectPrimary('t-pointerdown');
    pending.resolve();
    await expect(chat.getByText('Final reply.')).toBeVisible();
    await expect(chat.locator('.conversation-error')).toHaveCount(0);
    assert.deepEqual(reads(), ['', 'rev-old-1'], 'the final update must finish in a single request');
  } finally {
    pending.resolve();
    await context.close();
  }
}

async function checkFailedSecondaryRefresh(hoverFirst, failFirst, { selectWhileHeld = false, retryOrder } = {}) {
  const { context, page, snapshot, holds, log, itemsByTask } = await secondaryChat('t-older', hoverFirst);
  const chat = page.locator('[data-pane="chat:t-older"]');
  const alert = chat.locator('.conversation-error[role="alert"]');
  const retry = chat.getByRole('button', { name: 'Retry conversation' });
  const refresh = Promise.withResolvers(), hover = Promise.withResolvers();
  const initial = itemsByTask['t-older'];
  const final = { id: 'reply', taskId: 't-older', type: 'assistant', text: 'Final reply.', createdAt: now };
  const interim = (hoverFirst || selectWhileHeld) && !retryOrder;
  const reply = interim ? { ...final, text: 'Interim reply.' } : final;
  const delta = { partial: true, revision: 'rev-old-2', items: [reply] };
  const retried = Promise.withResolvers();
  const expectedReads = ['', initial.revision, initial.revision];
  try {
    await expect(chat.getByText('Theorem 4 checked.')).toBeVisible();
    const startRefresh = async () => {
      holds.items.set('t-older', { once: true, promise: refresh.promise, fail: true });
      const task = snapshot.tasks.find(task => task.id === 't-older');
      task.status = 'reviewing';
      task.updatedAt++;
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await expect.poll(() => holds.items.has('t-older')).toBe(false);
    };
    if (!hoverFirst) await startRefresh();
    holds.items.set('t-older', {
      once: true, promise: hover.promise,
      response: delta,
    });
    await page.locator('[data-task="t-older"]').hover();
    await expect.poll(() => holds.items.has('t-older')).toBe(false);
    if (hoverFirst) await startRefresh();
    const waitForFailure = () => page.waitForResponse(res => res.url().endsWith('/t-older/items?since=rev-old-1') && res.status() === 503);
    const failRefresh = async () => {
      const failed = waitForFailure();
      refresh.resolve();
      await (await failed).finished();
      await afterRender(page);
    };
    if (failFirst) {
      await failRefresh();
      await expect(alert).toContainText('Timeline unavailable');
      await expect(retry).toBeVisible();
    }
    if (selectWhileHeld) {
      // Selection must start a fresh foreground read despite the held hover.
      expectedReads.push(initial.revision);
      holds.items.set('t-older', { once: true, fail: true });
      const failed = waitForFailure();
      const row = page.locator('[data-task="t-older"]');
      await row.locator('.task-link').press('Enter');
      await expect(row).toHaveClass(/\bactive\b/);
      await (await failed).finished();
      await expect(retry).toBeVisible();
    }
    if (retryOrder) {
      // Start Retry against the same baseline without moving off the hovered row.
      expectedReads.push(initial.revision);
      holds.items.set('t-older', { once: true, promise: retried.promise, response: delta });
      await retry.press('Enter');
      await expect.poll(() => holds.items.has('t-older')).toBe(false);
      const release = async gate => {
        const success = page.waitForResponse(res => res.url().endsWith('/t-older/items?since=rev-old-1') && res.ok());
        gate.resolve();
        await (await success).finished();
        await afterRender(page);
      };
      const hoverWins = retryOrder === 'hover-first';
      await release(hoverWins ? hover : retried);
      await expect(chat.getByText(final.text)).toBeVisible();
      if (hoverWins) await expect(alert).toContainText('Timeline unavailable');
      else await expect(alert).toHaveCount(0);
      await release(hoverWins ? retried : hover);
      await expect(chat.getByText(final.text)).toBeVisible();
      await expect(retry).toHaveCount(0);
    } else {
      hover.resolve();
      await expect(chat.getByText(reply.text)).toBeVisible();
      if (!failFirst) await failRefresh();
    }
    if (interim) {
      await expect(alert).toContainText('Timeline unavailable');
      await expect(retry).toBeVisible();
      itemsByTask['t-older'] = { revision: 'rev-old-3', items: [...initial.items, final] };
      expectedReads.push('rev-old-2');
      await retry.click();
      await expect(chat.getByText(final.text)).toBeVisible();
      await expect(chat.getByText(reply.text)).toHaveCount(0);
    }
    await expect(alert).toHaveCount(0);
    if (!selectWhileHeld) {
      await page.locator('[data-task="t-pointerdown"] .task-link').press('Enter');
      await expect(page.getByText('Appendix table verified.')).toBeVisible();
      await expect(chat.getByText(final.text)).toBeVisible();
      await expect(alert).toHaveCount(0);
    }
    assert.deepEqual(log.items.filter(entry => entry.id === 't-older').map(entry => entry.since), expectedReads);
  } finally {
    refresh.resolve();
    hover.resolve();
    retried.resolve();
    await context.close();
  }
}

async function checkSecondaryChat() {
  const { context, page, snapshot, holds, itemsByTask } = await secondaryChat('t-older');
  const chat = page.locator('[data-pane="chat:t-older"]');
  await expect(chat.getByText('Theorem 4 checked.')).toBeVisible();
  const delayed = Promise.withResolvers();
  holds.items.set('t-older', { once: true, promise: delayed.promise });
  try {
    const task = snapshot.tasks.find(task => task.id === 't-older');
    task.updatedAt++;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect.poll(() => holds.items.has('t-older')).toBe(false);
    const previous = itemsByTask['t-older'];
    itemsByTask['t-older'] = {
      revision: 'rev-old-2',
      items: [...previous.items, { id: 'final', taskId: task.id, type: 'assistant', text: 'Final reply.', createdAt: now }],
    };
    await page.locator('[data-task="t-older"]').hover();
    await expect(chat.getByText('Final reply.')).toBeVisible();
    const older = page.waitForResponse(response => response.url().includes('/t-older/items?'));
    delayed.resolve();
    await (await older).finished();
  } finally {
    delayed.resolve();
  }
  await afterRender(page);
  await expect(chat.getByText('Final reply.')).toBeVisible();
  await expect(page.locator('[data-task="t-top"]')).toHaveClass(/\bactive\b/);
  await context.close();
}

async function archiveTask(page, id) {
  await page.locator(`[data-task="${id}"] .more-button`).click();
  await page.getByRole('menuitem', { name: 'Archive task', exact: true }).click();
}

async function checkReplacedUndo(action, input) {
  const { context, page, holds, log } = await setupFixture();
  const notice = page.locator('.sidebar-undo-notice');
  const button = notice.getByRole('button', { name: action });
  const second = Promise.withResolvers();
  try {
    await archiveTask(page, 't-older');
    await expect(notice).toContainText('Check theorem');
    holds.archive = second.promise;
    await archiveTask(page, 't-pointerdown');
    await expect.poll(() => log.archives.length).toBe(2);
    if (input === 'Space') {
      await button.focus();
      await page.keyboard.down('Space');
    } else {
      await button.hover();
      if (input !== 'pause') await page.mouse.down();
      else await button.focus();
    }
    await expect(notice).toHaveAttribute('data-paused', 'true');
    second.resolve();
    await expect(notice).toContainText('Audit appendix');
    await afterRender(page);
    await expect(button).toBeFocused();
    if (input !== 'Space') assert.ok(await button.evaluate(button => button.matches(':hover')));
    await expect(notice).toHaveAttribute('data-paused', 'true');
    if (input === 'pause') {
      await page.waitForTimeout(5200);
      await expect(notice).toBeVisible();
      await page.mouse.move(700, 400);
      await expect(notice).toHaveAttribute('data-paused', 'true');
      await page.locator('.task-search input').focus();
      await expect(notice).not.toHaveAttribute('data-paused', 'true');
      return;
    }

    if (input === 'mouse+Tab') {
      await page.keyboard.press('Tab');
      await expect(button).not.toBeFocused();
      assert.ok(await button.evaluate(button => button.matches(':hover')));
    }
    if (input === 'Space') await page.keyboard.up('Space');
    else await page.mouse.up();
    await afterRender(page);
    assert.equal(log.archives.length, 2, `${input} release must not undo a replacement`);
    await expect(notice).toContainText('Audit appendix');
    if (input !== 'mouse+Tab') await expect(button).toBeFocused();
    if (input === 'Space') await button.press('Space');
    else await button.click();
    await expect(notice).toHaveCount(0);
    assert.deepEqual(log.archives.slice(2), action === 'Undo' ? [{ id: 't-pointerdown', archived: false }] : []);
  } finally {
    second.resolve();
    await context.close();
  }
}

async function checkUndoDuringTitle(reducedMotion, input) {
  const { page, context, log } = await setupFixture({ controlledClock: true, reducedMotion });
  const pending = Promise.withResolvers();
  try {
    await page.clock.pauseAt(now + min);
    await page.route('**/tasks/t-older/title', async route => {
      await pending.promise;
      await route.fulfill({ json: {} });
    });
    await archiveTask(page, 't-older');
    const notice = page.locator('.sidebar-undo-notice');
    const undo = notice.getByRole('button', { name: 'Undo' });
    await expect(undo).toBeEnabled();
    await page.locator('.archive-toggle').click();
    const more = page.locator('[data-task="t-older"] .more-button');
    await more.click();
    const title = page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith('/t-older/title'));
    await page.getByRole('menuitem', { name: 'Generate task title' }).click();
    await title;
    await more.click();
    await expect(page.getByRole('menuitem', { name: 'Restore task' })).toBeDisabled();
    await page.keyboard.press('Escape');
    await page.mouse.move(700, 400);
    await expect(more).toBeFocused();
    await expect(undo).toHaveAttribute('aria-disabled', 'true');
    await expect(undo).toHaveAttribute('aria-busy', 'true');
    await expect(notice.getByRole('button', { name: 'Dismiss' })).toBeEnabled();
    await expect(notice).toHaveAttribute('data-paused', 'true');
    await page.clock.runFor(5500);
    await undo.click({ force: true });
    await expect(undo).toBeFocused();
    await resizeUndo(page, 820);
    await expect(undo).toBeFocused();
    await resizeUndo(page, 1220);
    await expect(undo).toBeFocused();
    if (input === 'mouse') {
      await undo.hover();
      await page.mouse.down();
    } else await page.keyboard.down('Space');
    pending.resolve();
    await expect(undo).toBeEnabled();
    await expect(undo).toBeFocused();
    if (input === 'mouse') await page.mouse.up();
    else await page.keyboard.up('Space');
    await page.clock.runFor(32);
    await expect(undo).toBeFocused();
    assert.equal(log.archives.length, 1, 'a press while locked must not restore on release');
    await page.keyboard.press('Enter');
    await expect(notice).toHaveCount(0);
    assert.deepEqual(log.archives.filter(entry => !entry.archived), [{ id: 't-older', archived: false }]);
  } finally {
    pending.resolve();
    await context.close();
  }
}

async function checkPressBeforeUndo(input, reducedMotion) {
  const { context, page, holds, log } = await setupFixture({ reducedMotion });
  const pending = Promise.withResolvers();
  const undo = page.locator('.sidebar-undo-button');
  try {
    await archiveTask(page, 't-older');
    await undo.focus();
    holds.archive = pending.promise;
    if (input === 'mouse') {
      await undo.hover();
      await page.mouse.down();
    } else await page.keyboard.down('Space');
    await page.keyboard.press('Enter');
    await expect(undo).toBeDisabled();
    await expect.poll(() => log.archives.length).toBe(2);
    pending.resolve('fail');
    await expect(page.getByText('Retry the undo.', { exact: true })).toBeVisible();
    await expect(undo).toBeEnabled();
    await expect(undo).toBeFocused();
    if (input === 'mouse') await page.mouse.up();
    else {
      await page.keyboard.down('Space'); // autorepeat after the failure
      await page.keyboard.up('Space');
    }
    await afterRender(page);
    const restores = () => log.archives.filter(entry => !entry.archived).map(entry => entry.id);
    assert.deepEqual(restores(), ['t-older'], 'a press predating Undo cannot retry it');
    if (input === 'mouse') await undo.click();
    else await page.keyboard.press('Space');
    await expect(undo).toHaveCount(0);
    assert.deepEqual(restores(), ['t-older', 't-older']);
  } finally {
    pending.resolve();
    await context.close();
  }
}

async function checkSelectedRestoreMenu(target, reducedMotion, external) {
  const { page, context, holds, log, snapshot } = await setupFixture({ viewport: { width: 820, height: 780 }, reducedMotion });
  const pending = Promise.withResolvers();
  try {
    const opener = page.getByRole('button', { name: 'Show task list' });
    const sidebar = page.locator('#task-sidebar');
    const row = sidebar.locator('[data-task="t-older"]');
    const toggle = sidebar.locator('.archive-toggle');
    await opener.click();
    await archiveTask(page, 't-older');
    const undo = page.locator('.sidebar-undo-button');
    await expect(undo).toBeVisible();
    await toggle.click();
    await row.locator('.task-link').press('Enter');
    await expect(sidebar).toBeHidden();
    await opener.click();
    await expect(row).toHaveClass(/\bactive\b/);
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    if (!external) {
      holds.archive = pending.promise;
      await undo.press('Enter');
      await expect.poll(() => log.archives.length).toBe(2);
    }
    const trigger = target === 'actions' ? sidebar.locator('.task-list-tools .more-button') : row.locator('.more-button');
    const menu = sidebar.locator('[role="menu"]:popover-open');
    await trigger.press('Enter');
    await expect(menu.getByRole('menuitem').first()).toBeFocused();
    if (external) {
      if (target === 'more') {
        const restore = menu.getByRole('menuitem', { name: 'Restore task' });
        await restore.focus();
        await expect(restore).toBeFocused();
      }
      snapshot.tasks.find(task => task.id === 't-older').archivedAt = undefined;
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
    } else pending.resolve();
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await expect(undo).toHaveCount(0);
    await expect(row).toHaveClass(/\bactive\b/);
    await expect(menu).toHaveCount(0);
    await expect(trigger).toBeEnabled();
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await expect(sidebar.locator('.task-search input')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(sidebar).toBeHidden();
    await expect(opener).toBeFocused();
    // A pointer click would light-dismiss the stale popover on its own.
    await opener.press('Enter');
    await expect(sidebar).toBeVisible();
    await expect(menu).toHaveCount(0);
    // Escape outside a still-open menu closes the drawer itself.
    await trigger.press('Enter');
    await expect(menu).toHaveCount(1);
    await toggle.focus();
    await expect(menu).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(sidebar).toBeHidden();
    await expect(menu).toHaveCount(0);
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  } finally {
    pending.resolve();
    await context.close();
  }
}

async function checkOverlappingUndoKeys(replace, reducedMotion) {
  const { context, page, holds, log } = await setupFixture({ reducedMotion });
  const archive = Promise.withResolvers(), restore = Promise.withResolvers();
  const notice = page.locator('.sidebar-undo-notice');
  const undo = notice.getByRole('button', { name: 'Undo' });
  try {
    await archiveTask(page, 't-older');
    await expect(notice).toContainText('Check theorem');
    if (replace) {
      holds.archive = archive.promise;
      await archiveTask(page, 't-pointerdown');
      await expect.poll(() => log.archives.length).toBe(2);
    }
    holds.archive = restore.promise;
    await undo.focus();
    await page.keyboard.down('Enter');
    await expect(undo).toBeDisabled();
    await expect.poll(() => log.archives.at(-1)).toEqual({ id: 't-older', archived: false });
    await page.keyboard.down('Space');
    await page.keyboard.up('Enter');
    if (replace) {
      archive.resolve();
      await expect(notice).toContainText('Audit appendix');
    } else {
      restore.resolve('fail');
      await expect(page.getByText('Retry the undo.', { exact: true })).toBeVisible();
    }
    await expect(undo).toBeEnabled();
    await expect(undo).toBeFocused();
    await page.keyboard.up('Space');
    await afterRender(page);
    const restores = () => log.archives.filter(entry => !entry.archived).map(entry => entry.id);
    assert.deepEqual(restores(), ['t-older'], 'a held Space must not restore another task or retry Undo');
    await expect(undo).toBeFocused();
    await page.keyboard.press(replace ? 'Space' : 'Enter');
    await expect(notice).toHaveCount(0);
    assert.deepEqual(restores(), ['t-older', replace ? 't-pointerdown' : 't-older']);
  } finally {
    archive.resolve();
    restore.resolve();
    await context.close();
  }
}

async function checkOverlappingUndo(action) {
  const { context, page, holds, log } = await setupFixture();
  const notice = page.locator('.sidebar-undo-notice');
  const undo = notice.getByRole('button', { name: 'Undo' });
  const dismiss = notice.getByRole('button', { name: 'Dismiss' });
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  try {
    await archiveTask(page, 't-older');
    await expect(notice).toContainText('Check theorem');
    holds.archive = first.promise;
    await undo.click();
    await expect.poll(() => log.archives.at(-1)).toEqual({ id: 't-older', archived: false });
    await expect(undo).toBeDisabled();
    await expect(dismiss).toBeDisabled();

    await archiveTask(page, 't-pointerdown');
    await expect(notice).toContainText('Audit appendix');
    assert.ok(await undo.isEnabled(), 'replacement Undo must be immediately available');
    assert.ok(await dismiss.isEnabled(), 'replacement Dismiss must be immediately available');
    if (action === 'Undo') {
      holds.archive = second.promise;
      await undo.click();
      await expect.poll(() => log.archives.at(-1)).toEqual({ id: 't-pointerdown', archived: false });
    } else {
      await dismiss.click();
      await expect(notice).toHaveCount(0);
    }

    // Undo finishes after refreshing the selected task's timeline.
    const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/tasks/t-top/items');
    first.resolve();
    await (await refreshed).finished();
    await expect(page.locator('[data-task="t-older"]')).toBeVisible();
    await afterRender(page);
    if (action === 'Undo') {
      // Finishing the old request cannot dismiss or unlock the newer request.
      await expect(notice).toContainText('Audit appendix');
      await expect(undo).toBeDisabled();
      await expect(dismiss).toBeDisabled();
      second.resolve();
      await expect(page.locator('[data-task="t-pointerdown"]')).toBeVisible();
    } else {
      assert.equal(log.archives.length, 3);
      await expect(page.locator('[data-task="t-pointerdown"]')).toHaveCount(0);
    }
    await expect(notice).toHaveCount(0);
  } finally {
    first.resolve();
    second.resolve();
    await context.close();
  }
}

async function checkBottomClamp(kind) {
  const { context, page, snapshot, log } = await setupFixture({ extraTasks: 9, viewport: { width: 1200, height: 520 } });
  try {
    await page.clock.setFixedTime(now);
    const list = page.locator('.task-list');
    const notice = page.locator('.sidebar-undo-notice');
    if (kind === 'undo expiry') {
      await page.locator('[data-task="t-pointerdown"] .more-button').click();
      await page.getByRole('menuitem', { name: 'Archive task', exact: true }).click();
      await expect(notice).toBeVisible();
      await expect(list.locator('.task-row')).toHaveCount(12);
    }
    const before = await list.evaluate(el => {
      el.scrollTop = el.scrollHeight;
      return { top: el.scrollTop, height: el.clientHeight };
    });
    const last = page.locator('[data-task="t-extra-9"]');
    await last.locator('.task-title').hover();
    const pin = last.locator('.task-pin');
    await pin.hover();
    const box = await pin.boundingBox();
    assert.ok(box);
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    await expect(list).not.toHaveAttribute('data-shift-guarded', 'true');
    if (kind === 'undo expiry') {
      // Leave the pointer over the last Pin through the five-second countdown.
      await expect(notice).toHaveCount(0);
      assert.ok(await list.evaluate(el => el.clientHeight) > before.height);
      await expect(last).toBeVisible();
    } else {
      if (kind === 'archive') snapshot.tasks.find(task => task.id === 't-extra-9').archivedAt = now;
      else snapshot.tasks = snapshot.tasks.filter(task => task.id !== 't-extra-9');
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await expect(last).toHaveCount(0);
    }
    assert.ok(await list.evaluate(el => el.scrollTop) < before.top, kind + ' clamps scrollTop');
    await page.waitForFunction(({ x, y }) =>
      document.elementFromPoint(x, y)?.closest('.task-pin')?.closest('.task-row')?.dataset.task === 't-extra-8', { x, y });
    await page.mouse.click(x, y);
    await afterRender(page);
    assert.deepEqual(log.pins, [], 'background ' + kind + ' must not pin the replacement row');
    await expect(list).toHaveAttribute('data-shift-guarded', 'true');
    await page.clock.setFixedTime(now + 550);
    await page.mouse.click(x, y);
    await expect.poll(() => log.pins).toEqual([{ id: 't-extra-8', pinned: true }]);
  } finally {
    await context.close();
  }
}

async function checkUndoClamp() {
  const { page, context } = await setupFixture({ extraTasks: 2, viewport: { width: 1200, height: 585 }, bumpArchiveTimestamp: true });
  try {
    const list = page.locator('.task-list');
    await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await archiveTask(page, 't-extra-2');
    const undo = page.locator('.sidebar-undo-button');
    await expect(undo).toBeVisible();
    // Advance past any archive guard, then freeze the clock inside Undo's
    // guard interval so a slow runner cannot make the next click succeed.
    await page.clock.setFixedTime(Date.now() + 550);
    await undo.click();
    await expect(undo).toHaveCount(0);
    await expect(list.locator('.task-row').first()).toHaveAttribute('data-task', 't-extra-2');
    const older = page.locator('[data-task="t-older"]');
    await older.locator('.task-link').click();
    await expect(older).toHaveClass(/\bactive\b/);
    await expect(list).not.toHaveAttribute('data-shift-guarded', 'true');
  } finally {
    await context.close();
  }
}

async function resizeUndo(page, width) {
  await page.setViewportSize({ width, height: 780 });
  await expect(page.locator(width === 820 ? 'body > .sidebar-undo-notice' : '.sidebar .sidebar-undo-notice')).toBeVisible();
}

async function checkCollapsedDrawerUndo(actionName, pendingRestore, reducedMotion) {
  const { page, context, holds, log } = await setupFixture({ controlledClock: true, viewport: { width: 1220, height: 780 } });
  const pending = Promise.withResolvers();
  try {
    await page.emulateMedia({ reducedMotion });
    await page.clock.pauseAt(now + min);
    const opener = page.getByRole('button', { name: 'Show task list' });
    await page.getByRole('button', { name: 'Hide task list' }).click();
    await page.clock.runFor(32);
    await expect(opener).toBeFocused();
    await page.setViewportSize({ width: 820, height: 780 });
    await opener.click();
    await expect(page.locator('.sidebar[role="dialog"]')).toBeVisible();
    await archiveTask(page, 't-older');
    const notice = page.locator('.sidebar-undo-notice');
    const undo = notice.getByRole('button', { name: 'Undo' });
    const action = notice.getByRole('button', { name: actionName });
    await expect(notice).toBeVisible();
    await page.mouse.move(700, 400);
    await page.clock.runFor(32);
    await undo.focus();
    if (pendingRestore) {
      holds.archive = pending.promise;
      await page.keyboard.press('Enter');
      await expect(action).toBeDisabled();
      await expect.poll(() => log.archives.length).toBe(2);
    }
    if (actionName === 'Dismiss') await page.keyboard.press('Tab');
    await expect(action).toBeFocused();

    await page.setViewportSize({ width: 1220, height: 780 });
    await expect(page.locator('body > .sidebar-undo-notice')).toBeVisible();
    await expect(action).toBeFocused();
    if (pendingRestore) {
      pending.resolve('fail');
      await expect(page.getByText('Retry the undo.', { exact: true })).toBeVisible();
      await expect(action).toBeEnabled();
    }
    await expect(notice).toHaveAttribute('data-paused', 'true');
    await page.clock.runFor(5500);
    await expect(action).toBeFocused();
    // The notice stays floating when returning to a closed drawer.
    await page.setViewportSize({ width: 820, height: 780 });
    await expect(opener).toHaveAttribute('aria-expanded', 'false');
    await expect(action).toBeFocused();
    await page.setViewportSize({ width: 1220, height: 780 });
    await expect(page.locator('.sidebar')).toBeHidden();
    await expect(action).toBeFocused();
    if (pendingRestore && actionName === 'Dismiss') {
      await page.keyboard.press('Shift+Tab');
      await expect(undo).toBeFocused();
    }
    await page.keyboard.press('Enter');
    await expect(notice).toHaveCount(0);
    await expect(page.locator('.sidebar')).toBeHidden();
    const expected = pendingRestore ? [true, false, false] : actionName === 'Undo' ? [true, false] : [true];
    assert.deepEqual(log.archives, expected.map(archived => ({ id: 't-older', archived })));
  } finally {
    pending.resolve('fail');
    await context.close();
  }
}

async function checkReducedMotionUndo() {
  const { page, context, holds, log } = await setupFixture({ controlledClock: true, viewport: { width: 1220, height: 780 } });
  const pending = Promise.withResolvers();
  try {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.clock.pauseAt(now + min);
    await archiveTask(page, 't-older');
    const notice = page.locator('.sidebar-undo-notice');
    const undo = notice.getByRole('button', { name: 'Undo' });
    const dismiss = notice.getByRole('button', { name: 'Dismiss' });
    await expect(notice).toBeVisible();
    await page.mouse.move(700, 400);
    await page.clock.runFor(32);
    const roundTrip = async () => {
      for (const action of [undo, dismiss]) {
        await action.focus();
        for (const width of [820, 1220]) {
          await resizeUndo(page, width);
          await expect(action).toBeFocused();
          await expect(notice).toHaveAttribute('data-paused', 'true');
          await page.clock.runFor(5500);
          await expect(action).toBeFocused();
        }
      }
    };
    await roundTrip();
    holds.archive = pending.promise;
    await undo.press('Enter');
    await expect.poll(() => log.archives.length).toBe(2);
    await expect(undo).toBeDisabled();
    await roundTrip();
    pending.resolve('fail');
    await expect(page.getByText('Retry the undo.', { exact: true })).toBeVisible();
    await expect(dismiss).toBeEnabled();
    await expect(dismiss).toBeFocused();
    await roundTrip();

    // Force CSS to win the race even on frames where React would move
    // the notice first. Clicking empty space during the gap cancels recovery.
    const hideBeforeResize = async () => {
      await notice.evaluate(el => { el.style.visibility = 'hidden'; });
      await expect(page.locator('body')).toBeFocused();
      await expect(notice).toHaveAttribute('data-paused', 'true');
    };
    await hideBeforeResize();
    await resizeUndo(page, 820);
    await expect(dismiss).toBeFocused();
    await resizeUndo(page, 1220);
    await undo.focus();
    await hideBeforeResize();
    await page.locator('.task-search input').focus();
    await resizeUndo(page, 820);
    await expect(notice).not.toHaveAttribute('data-paused', 'true');
    await resizeUndo(page, 1220);
    await undo.focus();
    await hideBeforeResize();
    const list = page.locator('.task-list');
    await list.click({ position: { x: 10, y: (await list.boundingBox()).height - 10 } });
    await expect(page.locator('body')).toBeFocused();
    await resizeUndo(page, 820);
    await expect(page.locator('body')).toBeFocused();
    await page.clock.runFor(5500);
    await expect(notice).toHaveCount(0);
  } finally {
    pending.resolve('fail');
    await context.close();
  }
}

async function checkUndoAfterArchiveSwitch(target, reducedMotion, timing = 'success', openMenu = false) {
  const { page, context, holds, log, snapshot } = await setupFixture({ viewport: { width: 820, height: 780 }, reducedMotion });
  const pending = Promise.withResolvers(), timeline = Promise.withResolvers();
  try {
    const opener = page.getByRole('button', { name: 'Show task list' });
    await opener.click();
    await archiveTask(page, 't-older');
    const notice = page.locator('.sidebar-undo-notice');
    await expect(notice).toBeVisible();
    if (timing !== 'external') {
      holds.archive = pending.promise;
      await notice.getByRole('button', { name: 'Undo' }).press('Enter');
      await expect.poll(() => log.archives.length).toBe(2);
    }
    const toggle = page.locator('.archive-toggle');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    const row = page.locator('[data-task="t-older"]');
    const actions = page.getByRole('button', { name: 'Task list actions' });
    const stops = {
      toggle,
      actions,
      link: row.locator('.task-link'),
      more: row.locator('.more-button'),
      Undo: notice.getByRole('button', { name: 'Undo' }),
      Dismiss: notice.getByRole('button', { name: 'Dismiss' }),
    };
    for (const name of Object.keys(stops)) {
      if (name === target) break;
      await page.keyboard.press('Tab');
    }
    await expect(stops[target]).toBeFocused();
    const menu = page.locator('#task-sidebar [role="menu"]:popover-open');
    if (openMenu) {
      await page.keyboard.press('Enter');
      await expect(menu.getByRole('menuitem').first()).toBeFocused();
    }
    if (target === 'Undo' || target === 'Dismiss') await expect(stops[target]).toBeDisabled();
    const fallback = target === 'toggle' ? toggle : page.locator('.task-search input');
    if (timing === 'external' || timing === 'poll-before-failure') {
      snapshot.tasks.find(task => task.id === 't-older').archivedAt = undefined;
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
    } else {
      if (timing === 'delayed-timeline') holds.items.set('t-top', { once: true, promise: timeline.promise });
      pending.resolve();
    }
    await expect(row).toHaveCount(0);
    if (openMenu) {
      await expect(menu).toHaveCount(0);
      await expect(actions).toHaveAttribute('aria-expanded', 'false');
    }
    if (timing === 'poll-before-failure' || timing === 'delayed-timeline') {
      // The list already changed. Focus must recover while Undo is still busy.
      if (timing === 'delayed-timeline') await expect.poll(() => holds.items.has('t-top')).toBe(false);
      await expect(notice.locator('.sidebar-undo-button')).toBeDisabled();
      await expect(fallback).toBeFocused();
      if (timing === 'poll-before-failure') {
        pending.resolve('fail');
        await expect(page.getByText('Retry the undo.', { exact: true })).toBeVisible();
      } else timeline.resolve();
    }
    await expect(notice).toHaveCount(0);
    await expect(actions).toBeDisabled();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await afterRender(page);
    await expect(fallback).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.locator('#task-sidebar')).toBeHidden();
    await expect(opener).toBeFocused();
  } finally {
    pending.resolve();
    timeline.resolve();
    await context.close();
  }
}

async function checkRestoreAfterMovingFocus(fromMenu) {
  const { page, context, snapshot } = await setupFixture();
  try {
    await archiveTask(page, 't-older');
    const notice = page.locator('.sidebar-undo-notice');
    await expect(notice).toBeVisible();
    await page.locator('.archive-toggle').click();
    const link = page.locator('[data-task="t-older"] .task-link');
    const destination = page.locator(fromMenu ? '.archive-toggle' : 'body');
    if (fromMenu) {
      await page.getByRole('button', { name: 'Task list actions' }).press('Enter');
      await destination.focus();
      await expect(page.getByRole('menu', { name: 'Task list actions' })).toBeVisible();
    } else {
      await link.focus();
      await expect(link).toBeFocused();
      // A click on non-interactive text deliberately leaves focus on the body.
      await page.getByText('Abstract tightened.').click();
    }
    await expect(destination).toBeFocused();
    snapshot.tasks.find(task => task.id === 't-older').archivedAt = undefined;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(link).toHaveCount(0);
    await expect(notice).toHaveCount(0);
    await afterRender(page);
    await expect(page.getByRole('menu', { name: 'Task list actions' })).toBeHidden();
    await expect(destination).toBeFocused();
  } finally {
    await context.close();
  }
}

async function checkResizedUndoFocus() {
  const { page, context, holds, log } = await setupFixture({ controlledClock: true, viewport: { width: 1220, height: 780 } });
  const pending = Promise.withResolvers();
  try {
    await page.clock.pauseAt(now + min);
    await archiveTask(page, 't-older');
    const undo = page.locator('.sidebar-undo-button');
    const dismiss = page.locator('.sidebar-undo-dismiss');
    await page.mouse.move(700, 400);
    await page.clock.runFor(32);
    for (const action of [undo, dismiss]) {
      await action.focus();
      // Activate without a pointer press moving focus to the toggle first.
      for (const name of ['Hide task list', 'Show task list']) {
        await page.getByRole('button', { name }).evaluate(button => button.click());
        await page.clock.runFor(32);
        await expect(action).toBeFocused();
        await expect(page.locator('.sidebar-undo-notice')).toHaveAttribute('data-paused', 'true');
      }
      for (const width of [820, 1220]) {
        await resizeUndo(page, width);
        await expect(action).toBeFocused();
        await page.clock.runFor(5500);
        await expect(action).toBeFocused();
      }
    }
    // Closing the drawer from elsewhere still returns focus to its opener.
    await resizeUndo(page, 820);
    const opener = page.getByRole('button', { name: 'Show task list' });
    await opener.click();
    await page.locator('.task-search input').press('Escape');
    await expect(opener).toBeFocused();
    await resizeUndo(page, 1220);

    holds.archive = pending.promise;
    await undo.press('Enter');
    await expect(dismiss).toBeDisabled();
    await page.keyboard.press('Tab');
    await expect(dismiss).toBeFocused();
    await resizeUndo(page, 820);
    await expect(dismiss).toBeFocused();
    await page.keyboard.press('Enter');
    await expect.poll(() => log.archives.length).toBe(2);
    pending.resolve('fail');
    await expect(dismiss).toBeEnabled();
    await expect(dismiss).toBeFocused();
    // Moving to another control relinquishes focus even when the notice moves again.
    await page.evaluate(() => Object.defineProperty(navigator, 'platform', { value: 'Linux' }));
    await page.keyboard.press('Control+k');
    const search = page.locator('dialog[data-command-palette] input');
    await expect(search).toBeFocused();
    await resizeUndo(page, 1220);
    await expect(search).toBeFocused();
    await page.clock.runFor(5500);
    await expect(undo).toHaveCount(0);
  } finally {
    pending.resolve('fail');
    await context.close();
  }
}

async function checkPaletteRenameDuringUndo(width, expire) {
  const { page, context, snapshot } = await setupFixture({ controlledClock: true });
  try {
    await page.clock.pauseAt(now + min);
    await archiveTask(page, 't-older');
    const notice = page.locator('.sidebar-undo-notice');
    await expect(notice).toBeVisible();
    await page.mouse.move(700, 400);
    if (width === 820) await resizeUndo(page, width);
    await page.clock.runFor(expire ? 4999 : 32);
    await page.evaluate(() => Object.defineProperty(navigator, 'platform', { value: 'Linux' }));
    await page.keyboard.press('Control+k');
    const palette = page.locator('dialog[data-command-palette]');
    await palette.getByText('Current task', { exact: true }).click();
    await palette.getByText('Rename task', { exact: true }).click();
    await expect(palette).toBeHidden();
    await expect(notice).toBeVisible();
    // Remove the other task's notice before releasing the Rename frame.
    if (expire) await page.clock.runFor(1);
    else {
      snapshot.tasks.find(task => task.id === 't-older').archivedAt = undefined;
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
    }
    await expect(notice).toHaveCount(0);
    const input = page.locator('[data-task="t-top"] .task-rename input');
    await expect(input).toHaveCount(0);
    await page.clock.runFor(32);
    await expect(input).toBeFocused();
  } finally {
    await context.close();
  }
}

async function checkFailedKeyboardUndo(moveFocus, resizeTo) {
  const { page, context, log, holds } = await setupFixture({ controlledClock: true, viewport: { width: 1220, height: 780 } });
  const pending = Promise.withResolvers();
  try {
    await page.clock.pauseAt(now + min);
    await archiveTask(page, 't-older');
    const undo = page.locator('.sidebar-undo-button');
    const notice = page.locator('.sidebar-undo-notice');
    await expect(undo).toBeVisible();
    await page.mouse.move(800, 400);
    await page.clock.runFor(3650);
    if (resizeTo === 1220) await resizeUndo(page, 820);
    await undo.focus();
    holds.archive = pending.promise;
    await page.keyboard.press('Enter');
    await expect(undo).toBeDisabled();
    await expect(undo).toBeFocused();
    await expect.poll(() => log.archives.length).toBe(2);
    const search = page.locator('.task-search input');
    if (moveFocus) await search.click();
    if (resizeTo) {
      await resizeUndo(page, resizeTo);
      await expect(undo).toBeFocused();
    }
    await page.clock.runFor(350);
    pending.resolve('fail');
    await expect(page.getByText('Retry the undo.', { exact: true })).toBeVisible();
    await expect(undo).toBeEnabled();
    if (moveFocus) {
      await expect(search).toBeFocused();
      await page.clock.runFor(1500);
      await expect(undo).toHaveCount(0);
      return;
    }
    await expect(undo).toBeFocused();
    await expect(notice).toHaveAttribute('data-paused', 'true');
    await page.clock.runFor(5500);
    await expect(undo).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(undo).toHaveCount(0);
    if (resizeTo === 820) await page.setViewportSize({ width: 1220, height: 780 });
    await expect(page.locator('[data-task="t-older"]')).toBeVisible();
    assert.deepEqual(log.archives.map(entry => entry.archived), [true, false, false]);
  } finally {
    pending.resolve('fail');
    await context.close();
  }
}

async function checkManualDismiss() {
  const { context, page } = await setupFixture({ extraTasks: 9, viewport: { width: 1200, height: 520 } });
  try {
    const list = page.locator('.task-list');
    await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await archiveTask(page, 't-extra-9');
    const dismiss = page.locator('.sidebar-undo-dismiss');
    await dismiss.hover();
    await expect(list).not.toHaveAttribute('data-shift-guarded', 'true');
    const before = await list.evaluate(el => el.scrollTop);
    // A slow test runner must not let an accidental 500 ms guard expire.
    await page.clock.setFixedTime(Date.now());
    await dismiss.click();
    const last = page.locator('[data-task="t-extra-8"]');
    await last.locator('.task-link').click();
    assert.ok(await list.evaluate(el => el.scrollTop) < before, 'manual dismissal clamps scrollTop');
    await expect(last).toHaveClass(/\bactive\b/);
    await expect(list).not.toHaveAttribute('data-shift-guarded', 'true');
  } finally {
    await context.close();
  }
}

async function checkManualResize() {
  const { context, page } = await setupFixture({ extraTasks: 9, viewport: { width: 1200, height: 520 } });
  try {
    await page.clock.setFixedTime(now);
    const list = page.locator('.task-list');
    await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await afterRender(page);
    const before = await list.evaluate(el => el.scrollTop);
    await page.setViewportSize({ width: 1200, height: 580 });
    await afterRender(page);
    const resized = await list.evaluate(el => el.scrollTop);
    assert.ok(resized < before, 'window resize must clamp the bottom scroll position');
    assert.equal(await list.getAttribute('data-shift-guarded'), null);
    // The fixture's splitter is horizontal motion only. Simulate a taller
    // sidebar while the real drag is active to force a second clamp.
    const splitter = page.locator('.panel-resizer');
    await splitter.hover();
    await page.mouse.down();
    await expect(page.locator('body')).toHaveClass(/\bresizing\b/);
    // Keep the drag active through delivery of the list's resize notification.
    await list.evaluate(el => new Promise(resolve => {
      const observer = new ResizeObserver(() => {
        observer.disconnect();
        resolve();
      });
      observer.observe(el);
      const sidebar = el.closest('.sidebar');
      sidebar.style.height = (sidebar.clientHeight + 60) + 'px';
    }));
    await page.mouse.up();
    assert.ok(await list.evaluate(el => el.scrollTop) < resized, 'splitter resize must clamp the list');
    assert.equal(await list.getAttribute('data-shift-guarded'), null);
  } finally {
    await context.close();
  }
}

async function checkScrollAnchoring(kind) {
  const unpin = kind === 'unpin';
  const { context, page, snapshot, log } = await setupFixture({
    extraTasks: 9, pinnedTaskIds: unpin ? ['t-extra-3'] : [], viewport: { width: 1200, height: 520 },
  });
  try {
    await page.clock.setFixedTime(now);
    const list = page.locator('.task-list');
    await list.evaluate(el => { el.scrollTop = 340; });
    const row = page.locator('[data-task="t-extra-5"]');
    await row.locator('.task-title').hover();
    const pin = row.locator('.task-pin');
    await pin.hover();
    const box = await pin.boundingBox();
    assert.ok(box);
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    assert.equal(await list.evaluate(el => el.scrollTop), 340);
    if (unpin) snapshot.pinnedTaskIds = [];
    else if (kind === 'insert') snapshot.tasks.push(makeTask('new', { updatedAt: now }));
    else snapshot.tasks = snapshot.tasks.filter(task => task.id !== 't-pointerdown');
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    if (unpin) await expect(list.locator('.task-row').first()).toHaveAttribute('data-task', 't-top');
    else await expect(list.locator('.task-row')).toHaveCount(snapshot.tasks.length);
    const [top, max] = await list.evaluate(el => [el.scrollTop, el.scrollHeight - el.clientHeight]);
    assert.ok(max > 340 && top !== 340, 'scroll anchoring must change the offset without clamping');
    const expected = unpin ? 't-extra-4' : 't-extra-5';
    // Row heights can be fractional while Chromium rounds the scroll adjustment.
    if (!unpin) assert.ok(Math.abs((await pin.boundingBox()).y - box.y) < 1, 'the visible Pin stayed stationary');
    await page.waitForFunction(({ x, y, expected }) =>
      document.elementFromPoint(x, y)?.closest('.task-pin')?.closest('.task-row')?.dataset.task === expected, { x, y, expected });
    await page.mouse.click(x, y);
    if (unpin) {
      await afterRender(page);
      assert.deepEqual(log.pins, [], 'the newly arrived Pin must be blocked');
      await page.clock.setFixedTime(now + 550);
      await page.mouse.click(x, y);
    }
    await expect.poll(() => log.pins).toEqual([{ id: expected, pinned: true }]);
  } finally {
    await context.close();
  }
}

async function checkOverlappingMutations(kind) {
  const { context, page, log } = await setupFixture({ bumpRenameTimestamp: true });
  const pin = kind === 'pin';
  const posts = pin ? log.pins : log.renames;
  const release = Promise.withResolvers();
  let held = false;
  try {
    await page.clock.setFixedTime(now);
    await page.route('**/api/state*', async route => {
      if (posts.length === 2) {
        // Keep the replacement GET in flight beyond the old five-second cutoff.
        await page.clock.setFixedTime(now + 5_500);
        return route.fallback();
      }
      if (posts.length !== 1) return route.fallback();
      held = true;
      await release.promise;
      await route.abort();
    });
    for (const id of ['t-older', 't-notes']) {
      const row = page.locator(`[data-task="${id}"]`);
      if (pin) {
        await row.locator('.task-title').hover();
        await row.locator('.task-pin').click();
      } else {
        await row.locator('.more-button').click();
        await page.getByRole('menuitem', { name: 'Rename…', exact: true }).click();
        const input = row.locator('.task-rename input');
        await input.fill('Renamed ' + id);
        await input.press('Enter');
      }
      if (id === 't-older') await expect.poll(() => held).toBe(true);
    }
    // Only the second refresh can publish the two edits together.
    const rows = page.locator('.task-row');
    await expect(rows.first()).toHaveAttribute('data-task', pin ? 't-older' : 't-notes');
    await expect(rows.nth(1)).toHaveAttribute('data-task', pin ? 't-notes' : 't-older');
    assert.deepEqual(posts.map(post => post.id), ['t-older', 't-notes']);
    assert.equal(await page.locator('.task-list').getAttribute('data-shift-guarded'), null, kind);
    const firstEdited = page.locator('[data-task="t-older"]');
    await firstEdited.locator('.task-link').click();
    await expect(firstEdited).toHaveClass(/\bactive\b/);
  } finally {
    release.resolve();
    await context.close();
  }
}

async function checkMutationOrder(kind, pollFirst) {
  const { context, page, log, holds } = await setupFixture();
  const response = Promise.withResolvers();
  try {
    await page.clock.setFixedTime(now);
    if (pollFirst) holds.afterCommit = response.promise;
    const pin = kind === 'pin';
    const target = page.locator(pin ? '[data-task="t-older"]' : '[data-task="t-pointerdown"]');
    if (pin) {
      await target.locator('.task-title').hover();
      await target.locator('.task-pin').click();
    } else {
      await target.locator('.more-button').click();
      await page.getByRole('menuitem', { name: 'Archive task', exact: true }).click();
    }
    await expect.poll(() => (pin ? log.pins : log.archives).length).toBe(1);
    if (pollFirst) await page.evaluate(() => window.dispatchEvent(new Event('online')));
    if (pin) await expect(page.locator('.task-row').first()).toHaveAttribute('data-task', 't-older');
    else await expect(target).toHaveCount(0);
    const notes = page.locator('[data-task="t-notes"]');
    await notes.locator('.task-link').click();
    await expect(notes).toHaveClass(/\bactive\b/);
    response.resolve();
    if (pin) await expect(target.locator('.task-pin')).not.toHaveAttribute('aria-disabled', 'true');
    else await expect(page.locator('.sidebar-undo-notice')).toBeVisible();
    await expect(page.locator('.task-list')).not.toHaveAttribute('data-shift-guarded', 'true');
  } finally {
    response.resolve();
    await context.close();
  }
}

async function checkHiddenUndo(mobile, keyboard = false) {
  const { context, page, log } = await setupFixture(mobile
    ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, colorScheme: 'dark' }
    : { colorScheme: 'light' });
  try {
    if (!mobile) await page.getByRole('button', { name: 'Hide task list' }).click();
    await expect(page.locator('.sidebar')).toBeHidden();
    // Exercise Ctrl+K even on a macOS test host.
    await page.evaluate(() => Object.defineProperty(navigator, 'platform', { value: 'Linux' }));
    await page.keyboard.press('Control+k');
    const palette = page.locator('dialog[data-command-palette]');
    await palette.getByText('Current task', { exact: true }).click();
    await palette.getByText('Archive task', { exact: true }).click();
    await expect(palette).toBeHidden();
    const notice = page.locator('.sidebar-undo-notice');
    await expect(notice).toHaveCount(1);
    await expect(notice).toBeInViewport({ ratio: 1 });
    await expect(notice).toHaveAttribute('role', 'status');
    await expect(notice).toHaveAttribute('aria-live', 'polite');
    await expect(notice).toContainText('Polish abstract');
    await expect(page.locator('.sidebar')).toBeHidden();
    if (keyboard) {
      await notice.getByRole('button', { name: 'Undo' }).focus();
      await page.keyboard.press('Enter');
      await expect(notice).toHaveCount(0);
      await expect(page.locator('[data-task="t-top"]')).toHaveClass(/\bactive\b/);
      await expect(page.getByRole('button', { name: 'Show task list' })).toBeFocused();
      return;
    }
    await page.screenshot({ animations: 'disabled', path: 'test-results/sidebar-triage-undo-hidden-' + (mobile ? 'mobile' : 'desktop') + '.png' });
    // Opening and closing the list moves the same notice between locations.
    await page.getByRole('button', { name: 'Show task list' }).click();
    await expect(page.locator('.sidebar .sidebar-undo-notice')).toBeInViewport({ ratio: 1 });
    await page.getByRole('button', { name: 'Hide task list' }).click();
    await expect(page.locator('.sidebar')).toBeHidden();
    await expect(notice).toHaveCount(1);
    await expect(notice).toBeInViewport({ ratio: 1 });
    const undo = notice.getByRole('button', { name: 'Undo' });
    if (mobile) await undo.focus();
    else await undo.hover();
    await expect(notice).toHaveAttribute('data-paused', 'true');
    if (mobile) await undo.tap();
    else await undo.click();
    await expect(notice).toHaveCount(0);
    await expect(page.locator('[data-task="t-top"]')).toHaveClass(/\bactive\b/);
    assert.deepEqual(log.archives, [{ id: 't-top', archived: true }, { id: 't-top', archived: false }]);
  } finally {
    await context.close();
  }
}

async function checkFilteredUndo() {
  const { context, page, log } = await setupFixture();
  try {
    await archiveTask(page, 't-older');
    const search = page.locator('.task-search input');
    await search.fill('appendix');
    const undo = page.locator('.sidebar-undo-button');
    await undo.focus();
    await page.keyboard.press('Enter');
    await expect(undo).toHaveCount(0);
    await expect(search).toBeFocused();
    await expect(search).toHaveValue('appendix');
    await expect(page.locator('[data-task="t-older"]')).toHaveCount(0);
    assert.deepEqual(log.archives, [{ id: 't-older', archived: true }, { id: 't-older', archived: false }]);
  } finally {
    await context.close();
  }
}

async function checkArchiveReorder(phase) {
  const { context, page, snapshot, log, holds } = await setupFixture();
  const pending = Promise.withResolvers();
  const start = now + 10_000;
  try {
    await page.clock.setFixedTime(start);
    const top = page.locator('[data-task="t-top"]');
    await top.locator('.task-title').hover();
    const box = await top.locator('.task-pin').boundingBox();
    assert.ok(box);
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    await page.locator('[data-task="t-pointerdown"] .more-button').click();
    if (phase === 'post') holds.archive = pending.promise;
    if (phase === 'timeline') holds.items.set('t-top', { promise: pending.promise, once: true });
    await page.getByRole('menuitem', { name: 'Archive task', exact: true }).click();
    await expect.poll(() => log.archives).toEqual([{ id: 't-pointerdown', archived: true }]);
    if (phase === 'post') {
      await expect(page.locator('[data-task="t-pointerdown"]')).toBeVisible();
    } else {
      await expect(page.locator('[data-task="t-pointerdown"]')).toHaveCount(0);
      await expect.poll(() => holds.items.has('t-top')).toBe(false);
      await expect(page.locator('.task-list')).not.toHaveAttribute('data-shift-guarded', 'true');
    }
    await page.mouse.move(x, y);
    snapshot.tasks.find(task => task.id === 't-older').updatedAt = start;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(page.locator('.task-row').first()).toHaveAttribute('data-task', 't-older');
    await page.waitForFunction(({ x, y }) =>
      document.elementFromPoint(x, y)?.closest('.task-pin')?.closest('.task-row')?.dataset.task === 't-older', { x, y });
    await page.mouse.click(x, y);
    await afterRender(page);
    assert.deepEqual(log.pins, [], 'old Pin coordinates must be guarded during Archive ' + phase);
    await expect(page.locator('.task-list')).toHaveAttribute('data-shift-guarded', 'true');
    pending.resolve();
    await expect(page.locator('.sidebar-undo-button')).toBeVisible();
    await page.clock.setFixedTime(start + 550);
    await page.mouse.click(x, y);
    await expect.poll(() => log.pins).toEqual([{ id: 't-older', pinned: true }]);
  } finally {
    pending.resolve();
    await context.close();
  }
}

async function checkArchiveRefreshFailure() {
  const { context, page, snapshot, log } = await setupFixture();
  try {
    const row = page.locator('[data-task="t-top"]');
    const undo = page.locator('.sidebar-undo-button');
    let offline = true;
    await page.route('**/api/state*', route => offline && snapshot.tasks.find(task => task.id === 't-top').archivedAt
      ? route.fulfill({ status: 503, json: { error: 'State unavailable' } })
      : route.fallback());
    await row.locator('.more-button').click();
    await page.getByRole('menuitem', { name: 'Archive task', exact: true }).click();
    const retry = page.getByRole('button', { name: 'Retry connection' });
    await expect(retry).toBeVisible();
    await afterRender(page);
    await expect(undo).toBeVisible();
    await expect(row).toHaveCount(0);
    offline = false;
    await retry.click();
    await expect(retry).toHaveCount(0);
    await afterRender(page);
    await expect(undo).toBeVisible();
    await undo.click();
    await expect(undo).toHaveCount(0);
    await expect(row).toHaveClass(/\bactive\b/);
    assert.deepEqual(log.archives, [{ id: 't-top', archived: true }, { id: 't-top', archived: false }]);
  } finally {
    await context.close();
  }
}

async function checkHeldPin() {
  const { context, page, snapshot, log } = await setupFixture();
  try {
    const start = now + 10_000;
    await page.clock.setFixedTime(start);
    snapshot.tasks.find(task => task.id === 't-older').updatedAt = start;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    const row = page.locator('[data-task="t-older"]');
    await expect(page.locator('.task-row').first()).toHaveAttribute('data-task', 't-older');
    await row.locator('.task-title').hover();
    const pin = row.locator('.task-pin');
    await pin.hover();
    await expect(page.locator('.task-list')).toHaveAttribute('data-shift-guarded', 'true');
    // Start 100 ms into the 500 ms guard and release 450 ms later, past both deadlines.
    await page.clock.setFixedTime(start + 100);
    await page.mouse.down();
    await page.clock.setFixedTime(start + 550);
    await page.mouse.up();
    await afterRender(page);
    assert.deepEqual(log.pins, [], 'a guarded press must not pin on release');
    await pin.click();
    await expect.poll(() => log.pins).toEqual([{ id: 't-older', pinned: true }]);
  } finally {
    await context.close();
  }
}

async function checkUndoContext() {
  const { context, page } = await setupFixture();
  const row = page.locator('[data-task="t-older"]');
  const undo = page.locator('.sidebar-undo-button');
  const search = page.locator('.task-search input');
  for (const origin of ['references', 'git']) {
    const link = page.locator('.' + origin + '-link');
    await link.click();
    await expect(link).toHaveAttribute('aria-current', 'page');
    await row.locator('.task-link').click();
    await expect(row).toHaveClass(/\bactive\b/);
    await row.locator('.more-button').click();
    await page.getByRole('menuitem', { name: 'Archive task', exact: true }).click();
    await expect(link).toHaveAttribute('aria-current', 'page');
    await expect(undo).toBeVisible();
    if (origin === 'git') {
      // Claim focus between React removing the notice and the next animation frame.
      await undo.evaluate(button => {
        const observer = new MutationObserver(() => {
          if (button.isConnected) return;
          observer.disconnect();
          document.querySelector('.task-search input').focus();
        });
        observer.observe(document.body, { childList: true, subtree: true });
      });
    }
    await undo.click();
    await expect(undo).toHaveCount(0);
    await afterRender(page);
    await expect(row).toHaveClass(/\bactive\b/);
    await expect(link).not.toHaveAttribute('aria-current', 'page');
    await expect(origin === 'git' ? search : row.locator('.task-link')).toBeFocused();
  }
  await context.close();
}

try {
  await checkResizedUndoFocus();
  await checkReducedMotionUndo();
  for (const fromMenu of [false, true]) await checkRestoreAfterMovingFocus(fromMenu);
  for (const motion of ['no-preference', 'reduce']) {
    for (const input of ['mouse', 'Space']) {
      await checkPressBeforeUndo(input, motion);
      await checkUndoDuringTitle(motion, input);
    }
    for (const external of [false, true]) {
      for (const target of ['actions', 'more']) await checkSelectedRestoreMenu(target, motion, external);
    }
    for (const replace of [false, true]) await checkOverlappingUndoKeys(replace, motion);
    for (const timing of ['success', 'external', 'poll-before-failure', 'delayed-timeline']) {
      for (const target of ['actions', 'more']) await checkUndoAfterArchiveSwitch(target, motion, timing, true);
    }
    for (const target of ['toggle', 'actions', 'link', 'more', 'Undo', 'Dismiss']) await checkUndoAfterArchiveSwitch(target, motion);
    for (const timing of ['external', 'poll-before-failure', 'delayed-timeline']) {
      for (const target of ['toggle', 'actions', 'link', 'more']) await checkUndoAfterArchiveSwitch(target, motion, timing);
    }
    for (const action of ['Undo', 'Dismiss']) {
      for (const pending of [false, true]) await checkCollapsedDrawerUndo(action, pending, motion);
    }
  }
  for (const width of [820, 1220]) await checkFailedKeyboardUndo(false, width);
  for (const width of [820, 1200]) {
    for (const expire of [false, true]) await checkPaletteRenameDuringUndo(width, expire);
  }
  await checkPollFirstRestore();
  for (const undo of [false, true]) await checkDelayedArchiveNavigation(undo);
  await checkOfflineRefresh();
  await checkOfflinePromotion();
  for (const fromArchived of [true, false]) {
    for (const action of ['immediate', 'Enter', 'Escape', 'toggle', 'click', 'reenter', 'outside']) await checkArchiveViewSwitch(fromArchived, action);
  }
  for (const mobile of [true, false]) {
    for (const restore of [true, false]) await checkInvalidatedUndo(mobile, restore);
  }
  await checkInvalidatedUndo(false, true, true);
  for (const kind of ['unpin', 'insert', 'remove']) await checkScrollAnchoring(kind);
  for (const kind of ['pin', 'rename']) await checkOverlappingMutations(kind);
  for (const kind of ['archive', 'delete', 'undo expiry']) await checkBottomClamp(kind);
  await checkManualDismiss();
  await checkManualResize();
  for (const kind of ['pin', 'archive']) {
    await checkMutationOrder(kind, true);
    await checkMutationOrder(kind, false);
  }
  for (const mobile of [false, true]) {
    await checkHiddenUndo(mobile);
    await checkHiddenUndo(mobile, true);
  }
  await checkFilteredUndo();
  await checkArchiveReorder('post');
  await checkArchiveReorder('timeline');
  await checkArchiveRefreshFailure();
  for (const getFirst of [true, false]) {
    await checkConcurrentReturn(getFirst, true);
    await checkConcurrentReturn(getFirst, false);
  }
  await checkFailedIncrementalPrefetch();
  await checkPendingNotes();
  for (const source of ['hover', 'foreground', 'completed']) await checkDelayedNotes(source);
  await checkDelayedTimeline();
  await checkDelayedTimeline(true);
  await checkReselectedTimeline();
  await checkNotesBeforeTimeline();
  await checkExpiredNotes(true);
  await checkExpiredNotes(false);
  await checkSecondaryChat();
  for (const hoverFirst of [true, false]) {
    for (const failFirst of [true, false]) await checkFailedSecondaryRefresh(hoverFirst, failFirst);
  }
  // Start held hovers after the update so they remain eligible for promotion
  // and race the foreground retry instead of being discarded as stale.
  await checkFailedSecondaryRefresh(false, true, { selectWhileHeld: true });
  for (const retryOrder of ['hover-first', 'retry-first']) {
    await checkFailedSecondaryRefresh(true, true, { retryOrder });
    await checkFailedSecondaryRefresh(false, true, { retryOrder, selectWhileHeld: true });
  }
  await checkSecondaryChatAcrossSelections();
  for (const hoverFirst of [true, false]) {
    for (const finalFirst of [true, false]) await checkPartialRace(hoverFirst, finalFirst);
  }
  await checkPartialRace(false, false, { failRecovery: true });
  await checkPartialRace(true, false, { selectDuringRecovery: true });
  await checkPartialRace(true, false, { selectDuringRecovery: true, failRecovery: true });
  await checkNoteMutation(true);
  await checkNoteMutation(false);
  await checkSelectDuringReturn(false);
  await checkSelectDuringReturn(true);
  await checkSelectDuringReturn(true, 'refresh');
  await checkSelectDuringReturn(false, 'post');
  await checkHeldPin();
  await checkReplacedUndo('Undo', 'pause');
  for (const action of ['Undo', 'Dismiss']) {
    for (const input of ['mouse', 'mouse+Tab', 'Space']) await checkReplacedUndo(action, input);
    await checkOverlappingUndo(action);
  }
  for (const key of ['Escape', 'Enter']) {
    await checkRenameReorder(key);
    await checkDeferredPin(key);
    await checkSelectedArchiveDuringRename(key);
  }
  await checkFilteredMobileRename();
  await checkUndoClamp();
  for (const moveFocus of [false, true]) await checkFailedKeyboardUndo(moveFocus);
  for (const kind of ['archive', 'delete']) await checkRemovedRename(kind);
  await checkArchiveDuringRename();
  await checkUndoContext();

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
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  // Observe the guarded reorder on its first frame. Assertion backoff can
  // otherwise consume the entire 500 ms window before the pointer arrives.
  await page.waitForFunction(() => document.querySelectorAll('.task-list[data-shift-guarded="true"] .task-row')[0]?.dataset.task === 't-older');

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
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForFunction(() => document.querySelectorAll('.task-list[data-shift-guarded="true"] .task-row')[1]?.dataset.task === 't-notes');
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

  // An interrupted IME session can omit compositionend. The next real
  // non-composing key must still end the edit, even without a blur event.
  for (const key of ['Enter', 'Escape']) {
    await renameTarget.locator('.task-link').dblclick();
    await renameInput.evaluate(el => el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })));
    await page.keyboard.press(key);
    await expect(renameInput).toHaveCount(0);
    await expect(renameTarget.locator('.task-link')).toBeFocused();
  }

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
  assert.equal(log.items.slice(itemsBeforeOffline).filter(entry => entry.id === 't-older').length, 0, 'offline hover must not fetch the hovered task');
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
  await checkMobileComposition(mobile);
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
  console.log('PASS: Sidebar triage polish verified (shift guard, scroll anchoring, bottom clamping on removal, Undo expiry, dismissal, restoration and keyboard retry, overlapping Pins and Renames with slow refresh, poll-first and POST-first mutations, dblclick/open-menu/scroll-offscreen/rename, IME rename during reorder and archival, automatic and explicit archive switches, overlapping Enter and Space, background Undo and open menu focus recovery, mobile rename focus, 5s pausable Undo + hidden and filtered sidebar focus + async nav races, prefetch + eviction safety + select-then-leave, light/dark/mobile/de).');
} catch (err) {
  if (errors.length) console.error('Page errors:', errors);
  throw err;
} finally {
  await browser.close();
  await server.close();
}
