import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium, expect } from '../../scripts/playwright.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const artifacts = await fs.mkdtemp(path.join(os.tmpdir(), 'papilot-vscode-chat-'));
const app = Fastify();
await app.register(staticFiles, { root: path.join(root, 'dist/web/chat') });
await app.register(staticFiles, { root: path.join(root, 'dist/web/paper'), prefix: '/paper/', decorateReply: false });
app.get('/', async (_, reply) => reply.type('text/html').send('<!doctype html><html><head><meta name="color-scheme" content="light dark"><link rel="stylesheet" href="/view.css"></head><body class="vscode-dark"><div id="root"></div><script type="module" src="/view.js"></script></body></html>'));
app.get('/task-pdf', async (_, reply) => reply.type('text/html').send('<!doctype html><html lang="en"><head><meta name="color-scheme" content="light dark"><link rel="stylesheet" href="/paper/view.css"></head><body class="vscode-dark"><div id="root"></div><script type="module" src="/paper/view.js"></script></body></html>'));
app.get('/fixture.pdf', async (_, reply) => reply.type('application/pdf').send(await fs.readFile(path.join(root, '../tests/fixtures/outline.pdf'))));
app.get('/replacement.pdf', async (_, reply) => reply.type('application/pdf').send(await fs.readFile(path.join(root, '../examples/papilot-paper/preview/main.pdf'))));
app.get('/thumbnail.svg', async (_, reply) => reply.type('image/svg+xml').send('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="white"/></svg>'));
await app.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });
const page = await browser.newPage({ locale: 'en-US', viewport: { width: 360, height: 850 } });
const errors = [], requests = [];
page.on('pageerror', error => errors.push(error.message));
const task = { id: 'first', projectId: 'project', document: 'paper/main.tex', name: 'first', title: 'Clarify the paper', instructions: '', worktree: '/tmp/first', threadId: null, turnId: null, model: null, agent: 'codex', status: 'reviewing', createdAt: 1, updatedAt: 1, feedbackCursor: 0, error: null, review: null };
const second = { ...task, worktree: '/tmp/second', id: 'second', name: 'second', title: 'Revise the slides', document: 'slides/main.tex' };
const runtime = { connected: true, authenticated: true, account: null, error: null, models: [{ id: 'test-model', name: 'Test model', isDefault: true, efforts: ['low', 'medium'], defaultEffort: 'medium' }] };
const snapshot = { version: 'test', supportsTaskSync: true, manuscriptRevision: 0, projects: [{ id: 'project', name: 'Project', path: '/tmp/test', createdAt: 1 }], tasks: [task, second], requests: [], runtime, runtimes: { codex: runtime } };
const attachment = { id: 'figure', projectId: task.projectId, name: 'figure.png', size: 1024, mime: 'image/png' };
const attachmentRoute = `/api/projects/${task.projectId}/attachments/${attachment.id}`, pageRoute = `/api/tasks/${task.id}/pages/view-0.png`;
const buildError = 'Wait for the current review build to finish before syncing.';
const third = { ...task, id: 'third', worktree: '/tmp/third', title: 'Edit the abstract' };
const pushAhead = new Set([task, third]);
let targetsResponse, pushFailure, pushConflict = false;
let pullResponse, added = 1;
let previewResponse, synced = false, building = true;
let selected = task, failItems = false, taskPdf = false;
const state = () => ({ type: 'state', view: { kind: 'chat' }, task: selected, snapshot, skills: [] });
await page.exposeFunction('hostRequest', message => {
  requests.push(message);
  if (taskPdf && message.type === 'ready') return {
    value: {}, state: { type: 'state', view: { kind: 'taskPdf', id: task.id }, pdf: '/fixture.pdf', place: { key: 'task-build', at: 1, place: { page: 1, rect: [0.2, 0.2, 0.5, 0.25] } } },
  };
  if (message.type === 'ready') return { state: state(), value: {} };
  if (message.type === 'command') return { value: null };
  if (message.type === 'resource' && [attachmentRoute, pageRoute].includes(message.route)) return { value: '/thumbnail.svg' };
  if (message.type !== 'api') throw new Error('Unexpected bridge request: ' + message.type);
  if (/\/items$/.test(message.route)) return failItems ? { error: 'Conversation unavailable' } : { value: { items: [
    ...(selected.id === task.id ? [
      { id: 'user', taskId: task.id, type: 'user', text: 'See the attachment.', createdAt: 1, meta: { attachments: [attachment] } },
      { id: 'page', taskId: task.id, type: 'pdf', text: '1', createdAt: 2, pages: [{ file: 'view-0.png', index: 0, label: '1' }] },
    ] : []),
    { id: selected.id + '-reply', taskId: selected.id, type: 'assistant', text: 'Ready to revise ' + selected.document, createdAt: 3 },
  ] } };
  if (message.route.endsWith('/sync-targets') && targetsResponse) return targetsResponse;
  if (message.route === '/api/projects/project/tasks/second/sync-targets') return { value: {
    targets: [...pushAhead].map(item => ({ taskId: item.id, title: item.title, status: item.status, pendingNotificationId: item.pendingManuscriptSync?.revision ?? item.pendingManuscriptSync?.id ?? null, overlapping: item === task })), sourceFiles: ['main.tex'],
  } };
  if (message.route.endsWith('/sync-manuscript') && message.body.mode === 'notify'
    && task.pendingManuscriptSync?.revision && message.body.expectedNotificationIds?.first !== task.pendingManuscriptSync.revision) {
    const stale = { taskId: task.id, status: 'stale', mode: 'notify', files: [] };
    return { value: message.body.taskIds ? { results: [stale] } : stale };
  }
  if (message.route === '/api/projects/project/sync-manuscript' && message.body.mode === 'notify') {
    if (pushFailure) return pushFailure;
    if (pushConflict) return { value: { results: [{ taskId: task.id, status: 'conflict', mode: 'notify', files: ['main.tex'] }] } };
    if (message.body.taskIds.includes(third.id)) {
      pushAhead.delete(third);
      return { value: { results: [{ taskId: third.id, status: 'synced', mode: 'notify', files: ['main.tex'] }] } };
    }
    pushAhead.delete(task);
    task.pendingManuscriptSync = { id: 'batch', files: ['main.tex'], notifyPending: true };
    return { value: { results: [{ taskId: task.id, status: 'error', mode: 'notify', pendingNotificationId: 'batch', files: [], error: 'Queue unavailable' }] } };
  }
  if (message.route === '/api/projects/project/sync-manuscript') return { value: {
    results: [{ taskId: task.id, status: 'synced', mode: message.body.mode, files: ['main.tex'] }],
  } };
  if (message.method === 'DELETE' && message.route.split('?')[0] === '/api/tasks/first/pending-sync') {
    const query = new URL(message.route, 'http://localhost').searchParams;
    const pending = task.pendingManuscriptSync;
    if (query.get('revision') === pending.id && query.get('notifyPending') === String(Boolean(pending.notifyPending)))
      task.pendingManuscriptSync = null;
    return { value: task };
  }
  if (message.route === '/api/tasks/first/sync-manuscript') {
    if (pullResponse) return pullResponse;
    if (building) return { status: 409, error: buildError };
    if (message.body.mode === 'context') {
      synced = true;
      task.lastSyncedAt = (task.lastSyncedAt ?? 0) + 1;
      task.pendingManuscriptSync = { id: 'context', files: ['main.tex'], added: 1, removed: 0, retryNotification: task.pendingManuscriptSync };
      return { value: { status: 'synced', notified: false } };
    }
    if (!synced) {
      synced = true;
      task.lastSyncedAt = 10;
      task.pendingManuscriptSync = { id: 'sync', files: ['main.tex'], added: 1, removed: 0, notifyPending: true };
      return { status: 409, error: 'Queue unavailable' };
    }
    task.pendingManuscriptSync = null;
    return { value: { status: 'synced', notified: true } };
  }
  if (message.route === '/api/tasks/first/manuscript-updates' && previewResponse) return previewResponse;
  if (/\/manuscript-updates(?:\?diff=1)?$/.test(message.route)) return { value: {
    ahead: !synced && selected.id === task.id && Boolean(snapshot.manuscriptRevision), files: ['main.tex'], added, removed: 0,
    sources: second.delivery && !second.delivery.pending && second.delivery.mode !== 'branch' ? [{ taskId: second.id, title: second.title }] : [],
  } };
  if (/\/messages$/.test(message.route)) return { value: selected };
  if (/\/model$/.test(message.route)) return { value: selected };
  if (/\/(?:prepare|reconcile)$/.test(message.route)) return { value: selected };
  if (message.route === '/api/reconnect') return { value: {} };
  if (/\/usage$/.test(message.route)) return { value: { usage: null } };
  if (message.route === '/api/quick-notes') return { value: { notes: [] } };
  if (message.route === '/api/settings/effects') return { value: { enabled: true } };
  if (message.route === '/api/settings/note-alternatives') return { value: { enabled: true, range: 'few' } };
  throw new Error('Unexpected bridge route: ' + message.route);
});
await page.addInitScript(() => {
  window.acquireVsCodeApi = () => ({ postMessage: async message => {
    let response;
    try { response = await window.hostRequest(message); }
    catch (error) { response = { error: error.message }; }
    if (response.state) window.dispatchEvent(new MessageEvent('message', { data: response.state }));
    window.dispatchEvent(new MessageEvent('message', { data: { id: message.id, ...response } }));
  } });
});
const select = async value => { selected = value; await page.evaluate(value => window.dispatchEvent(new MessageEvent('message', { data: value })), state()); };
try {
  await page.goto(`http://127.0.0.1:${app.server.address().port}`);
  // VS Code supplies these variables; exercise the same CSS in a narrow sidebar.
  const colors = {
    'font-family': 'sans-serif', 'editor-font-family': 'monospace', 'font-size': '13px',
    'editor-background': '#1e1e1e', 'sideBar-background': '#252526', 'input-background': '#313131',
    'list-hoverBackground': '#2a2d2e', 'list-activeSelectionBackground': '#094771', 'editorWidget-background': '#252526',
    foreground: '#cccccc', descriptionForeground: '#aaaaaa', 'panel-border': '#454545', 'focusBorder': '#007fd4',
    'button-background': '#0e639c', 'button-foreground': '#ffffff', errorForeground: '#f48771',
  };
  await page.evaluate(colors => { for (const [key, value] of Object.entries(colors)) document.documentElement.style.setProperty('--vscode-' + key, value); }, colors);
  await expect(page.getByText('Ready to revise paper/main.tex')).toBeVisible();
  for (const [link, route] of [[page.getByRole('link', { name: /figure\.png/ }), attachmentRoute], [page.locator('.tool-pages a'), pageRoute]]) {
    await expect.poll(() => link.locator('img').evaluate(img => img.naturalWidth)).toBeGreaterThan(0);
    await expect(link).toHaveAttribute('href', `command:papilot.openResource?${encodeURIComponent(JSON.stringify([route, task.id]))}`, { timeout: 4000 });
    await expect(link).not.toHaveAttribute('target', '_blank');
  }
  const input = page.getByRole('textbox', { name: 'Instructions for Codex' });
  await input.fill('Keep this draft for the paper.');
  const banner = page.locator('[data-task-sync-banner]');
  const previews = () => requests.filter(request => request.route === '/api/tasks/first/manuscript-updates').length;
  await expect.poll(previews).toBe(1);
  await expect(banner).toHaveCount(0);
  second.delivery = { mode: 'workspace', accepted: 'revision', pending: true };
  snapshot.manuscriptRevision = 1;
  await select(task);
  await expect(banner).toContainText('Manuscript updated');
  second.delivery.pending = false;
  await select(task);
  await expect(banner).toContainText(second.title);
  assert.equal(previews(), 3);
  second.delivery.mode = 'branch';
  await select(task);
  await expect(banner).toContainText('Manuscript updated');
  assert.equal(previews(), 4);
  await banner.getByRole('button', { name: 'Diff' }).click();
  const dialog = page.locator('dialog[open][data-task-sync-dialog]');
  const actions = ['Sync context', 'Sync & notify'].map(name => dialog.getByRole('button', { name }));
  for (const action of actions) await expect(action).toBeEnabled();
  await select({ ...task, status: 'uncertain' });
  await expect(banner.locator('[data-sync-action="context"]')).toBeDisabled();
  for (const action of actions) await expect(action).toBeDisabled();
  await select(task);
  for (const action of actions) await expect(action).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(input).toHaveValue('Keep this draft for the paper.');
  second.delivery.mode = 'workspace';
  second.review = { state: 'done', round: 1, counts: { pending: 0 }, files: [] };
  await select({ ...second, worktree: snapshot.projects[0].path });
  await expect(page.getByText('Ready to revise slides/main.tex')).toBeVisible();
  assert.ok(!requests.some(request => /tasks\/second\/(manuscript-updates|sync-targets)/.test(request.route)));
  await select(task);
  const refreshPreview = async () => {
    const count = previews();
    snapshot.manuscriptRevision++;
    await select(task);
    await expect.poll(previews).toBeGreaterThan(count);
  };
  previewResponse = { status: 409, error: 'Finish or abort the merge first.' };
  await refreshPreview();
  await expect(banner.getByRole('alert')).toHaveText(previewResponse.error);
  await select(second);
  await expect(page.getByText('Ready to revise slides/main.tex')).toBeVisible();
  await expect(banner).toHaveCount(0);
  await select(task);
  await expect(banner.getByRole('alert')).toHaveText(previewResponse.error);
  previewResponse = undefined;
  await refreshPreview();
  await expect(banner.getByRole('alert')).toHaveCount(0);
  const chip = page.locator('[data-pending-sync-chip]');
  for (const resolution of ['revert', 'remote', 'local']) {
    await banner.locator('[data-sync-action="notify"]').click();
    await expect(banner.getByRole('alert')).toHaveText(buildError);
    if (resolution === 'local') {
      building = false;
      await banner.locator('[data-sync-action="context"]').click();
    } else {
      synced = true;
      if (resolution === 'remote') {
        task.lastSyncedAt = 1;
        task.pendingManuscriptSync = { id: 'other', files: ['main.tex'], added: 1, removed: 0 };
      }
      await refreshPreview();
    }
    if (resolution === 'remote') {
      await expect(chip).toBeVisible();
      task.pendingManuscriptSync = { ...task.pendingManuscriptSync, id: 'second', notifyPending: true, note: 'Check second edit' };
      await chip.getByRole('button', { name: 'Remove synced context' }).click();
      await expect(chip.getByRole('button', { name: 'Retry' })).toBeVisible();
      const request = requests.find(item => item.method === 'DELETE');
      assert.deepEqual(Object.fromEntries(new URL(request.route, 'http://localhost').searchParams), { revision: 'other', notifyPending: 'false' });
      assert.equal(task.pendingManuscriptSync.note, 'Check second edit');
    }
    if (resolution !== 'revert') {
      await chip.getByRole('button', { name: 'Remove synced context' }).click();
      await expect(chip).toHaveCount(0);
      await refreshPreview();
    }
    await expect(page.locator('.task-sync-alert')).toHaveCount(0);
    await expect(banner).toHaveCount(0);
    synced = false;
    await refreshPreview();
  }
  await banner.locator('[data-sync-action="notify"]').click();
  await expect(chip).toBeVisible();
  await refreshPreview();
  await expect(chip.getByRole('alert')).toContainText('Queue unavailable');
  await page.screenshot({ path: path.join(artifacts, 'chat-sync-retry.png') });
  synced = false;
  await refreshPreview();
  await banner.locator('[data-sync-action="context"]').click();
  await expect(banner).toHaveCount(0);
  await expect(chip.getByRole('alert')).toContainText('Queue unavailable');
  await select(second);
  await expect(chip).toHaveCount(0);
  await select(task);
  await expect(chip.getByRole('alert')).toContainText('Agent notification pending.');
  await chip.getByRole('button', { name: 'Retry' }).click();
  await expect(chip).toHaveCount(0);
  await expect(banner).toHaveCount(0);
  assert.deepEqual(requests.filter(request => request.route === '/api/tasks/first/sync-manuscript').map(request => request.body), [
    { mode: 'notify', sourceTaskId: second.id }, { mode: 'notify', sourceTaskId: second.id },
    { mode: 'notify', sourceTaskId: second.id }, { mode: 'context', sourceTaskId: second.id },
    { mode: 'notify', sourceTaskId: second.id }, { mode: 'context', sourceTaskId: second.id }, { mode: 'notify', expectedNotificationIds: { first: 'sync' } },
  ]);
  for (const edit of [false, true]) {
    task.pendingManuscriptSync = { id: 'initial', revision: 'displayed', files: ['main.tex'], added: 1, removed: 0, notifyPending: true };
    await refreshPreview();
    const retry = chip.getByRole('button', { name: 'Retry' });
    await expect(retry).toBeVisible();
    task.pendingManuscriptSync = { ...task.pendingManuscriptSync, revision: 'updated', note: 'Check second edit' };
    synced = !edit;
    const count = previews();
    await retry.click();
    await expect.poll(previews).toBeGreaterThan(count);
    const lastPull = () => requests.filter(request => request.route === '/api/tasks/first/sync-manuscript').at(-1).body;
    assert.deepEqual(lastPull().expectedNotificationIds, { first: 'displayed' });
    assert.equal(task.pendingManuscriptSync.note, 'Check second edit');
    synced = true;
    await (edit ? banner.locator('[data-sync-action="notify"]') : retry).click();
    await expect(chip).toHaveCount(0);
    assert.deepEqual(lastPull().expectedNotificationIds, { first: 'updated' });
  }
  for (const status of ['synced', 'stale']) {
    synced = false;
    added = 2;
    await refreshPreview();
    await expect(banner).toContainText('+2');
    const gate = Promise.withResolvers();
    pullResponse = gate.promise;
    const pull = banner.locator('[data-sync-action="context"]');
    await pull.click();
    await expect(pull).toBeDisabled();
    added = 9;
    await refreshPreview();
    await expect(banner).toContainText('+9');
    const recheck = Promise.withResolvers();
    previewResponse = recheck.promise;
    gate.resolve({ value: { status, mode: 'context', files: [] } });
    await expect(pull).toBeEnabled();
    await expect(banner).toContainText('+9');
    recheck.resolve({ value: { ahead: true, files: ['main.tex'], added: 10, removed: 0 } });
    await expect(banner).toContainText('+10');
    previewResponse = undefined;
    pullResponse = undefined;
    synced = true;
  }
  snapshot.tasks.push(third);
  targetsResponse = { status: 503, error: 'Discovery unavailable' };
  await select(second);
  const push = page.locator('[data-task-sync-push]');
  await expect(push.getByRole('alert')).toHaveText(targetsResponse.error);
  const discoveries = () => requests.filter(request => request.route?.endsWith('/sync-targets')).length;
  const failed = discoveries();
  targetsResponse = undefined;
  await expect(push.getByRole('button', { name: 'Retry' })).toBeVisible();
  await push.getByRole('button', { name: 'Retry' }).click();
  await expect.poll(discoveries).toBeGreaterThan(failed);
  await expect(push.getByRole('alert')).toHaveCount(0);
  await expect(push.locator('[data-sync-target="first"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(banner).toHaveCount(0);
  await page.screenshot({ path: path.join(artifacts, 'chat-sync-push.png') });
  const recipient = push.locator('[data-sync-target="first"]');
  const note = push.locator('.task-sync-note');
  const submissions = () => requests.filter(request => request.route === '/api/projects/project/sync-manuscript');
  const refreshTargets = async () => {
    const count = discoveries();
    snapshot.manuscriptRevision++;
    await select(second);
    await expect.poll(discoveries).toBeGreaterThan(count);
  };
  for (const outcome of ['completed', 'issued', 'stale']) {
    const post = Promise.withResolvers(), discovery = Promise.withResolvers();
    const other = push.locator('[data-sync-target="third"]');
    const notify = push.locator('[data-sync-action="notify"]');
    pushFailure = post.promise;
    await note.fill('Keep this note');
    const count = submissions().length;
    await notify.click();
    await expect.poll(() => submissions().length).toBeGreaterThan(count);
    if (outcome === 'completed') {
      pushAhead.delete(task);
      task.pendingManuscriptSync = { id: 'issued', notifyPending: true };
      await refreshTargets();
      await expect(recipient).toHaveCount(0);
      task.pendingManuscriptSync = null;
      pushAhead.add(task);
      await refreshTargets();
      await expect(recipient).toHaveAttribute('aria-pressed', 'false');
      post.resolve({ value: { results: [{
        taskId: task.id, mode: 'notify', status: 'error', files: [], pendingNotificationId: 'issued', error: 'Queue unavailable',
      }] } });
      await expect(recipient).toBeEnabled();
      await expect(recipient).toHaveAttribute('aria-pressed', 'false');
      await expect(push.getByRole('alert')).toHaveCount(0);
      await recipient.click();
      await expect(note).toHaveValue('');
      continue;
    }
    if (outcome === 'issued') {
      pushAhead.delete(third);
      await refreshTargets();
      await expect(other).toHaveCount(0);
      pushAhead.delete(task);
      task.pendingManuscriptSync = { id: 'issued', notifyPending: true };
      post.resolve({ value: { results: [{
        taskId: task.id, mode: 'notify', status: 'error', files: [], pendingNotificationId: 'issued', error: 'Queue unavailable',
      }] } });
      await expect(push.getByRole('alert')).toContainText('Queue unavailable');
      pushAhead.add(third);
      await refreshTargets();
      await expect(other).toBeEnabled();
      await expect(recipient).toHaveAttribute('aria-pressed', 'true');
      await expect(note).toHaveValue('Keep this note');
      await expect(push.getByRole('alert')).toContainText('Queue unavailable');
    } else {
      task.pendingManuscriptSync = { id: 'new', notifyPending: true };
      targetsResponse = discovery.promise;
      await refreshTargets();
      post.resolve({ value: { results: [{ taskId: task.id, mode: 'notify', status: 'stale', files: [] }] } });
      await expect(other).toBeEnabled();
      targetsResponse = undefined;
      discovery.resolve({ value: { targets: [{ taskId: task.id, title: task.title, status: task.status, overlapping: true, pendingNotificationId: 'new' }] } });
      await expect(recipient).toHaveAttribute('aria-pressed', 'false');
      await recipient.click();
      await expect(note).toHaveValue('');
    }
    pushFailure = { error: 'Bridge disconnected' };
    await notify.click();
    await expect(push.getByRole('alert')).toContainText('Bridge disconnected');
    assert.deepEqual(submissions().at(-1).body.expectedNotificationIds, { first: task.pendingManuscriptSync.id });
    pushFailure = undefined;
    pushAhead.add(task);
    task.pendingManuscriptSync = null;
    await refreshTargets();
    await expect(recipient).toHaveAttribute('aria-pressed', 'false');
    await recipient.click();
  }
  // Neither a lost request nor a late batch result may undo newer discovery.
  const delayed = ['error', 'stale', 'conflict', 'synced'];
  for (const outcome of ['unsent', 'in flight', 'failed', ...delayed]) for (const previous of [null, 'original']) {
    const batch = delayed.includes(outcome);
    task.pendingManuscriptSync = previous && { id: previous, notifyPending: true };
    await refreshTargets();
    const responseGate = Promise.withResolvers();
    const disconnected = { error: 'Bridge disconnected' };
    pushFailure = outcome === 'in flight' || batch ? responseGate.promise : disconnected;
    await note.fill('OLD');
    if (outcome !== 'unsent') {
      const count = submissions().length;
      await push.locator('[data-sync-action="notify"]').click();
      await expect.poll(() => submissions().length).toBeGreaterThan(count);
      assert.deepEqual(submissions().at(-1).body, {
        sourceTaskId: second.id, taskIds: [task.id], mode: 'notify', note: 'OLD',
        ...(previous && { expectedNotificationIds: { first: previous } }),
      });
      if (outcome === 'failed') await expect(push.getByRole('alert')).toContainText(disconnected.error);
    }
    await refreshTargets();
    await expect(note).toHaveValue('OLD');
    pushAhead.delete(third);
    task.pendingManuscriptSync = { id: previous ?? 'new', revision: 'updated', notifyPending: true, note: 'NEW' };
    await refreshTargets();
    await refreshTargets();
    await expect(recipient).toHaveAttribute('aria-pressed', 'false');
    pushFailure = disconnected;
    responseGate.resolve(batch ? { value: { results: [{
      taskId: task.id, mode: 'notify', status: outcome, pendingNotificationId: previous, files: [], error: 'Old failure',
    }] } } : disconnected);
    await expect(recipient).toBeEnabled();
    await expect(push.locator('[data-sync-target="third"]')).toHaveCount(0);
    await expect(recipient).toHaveAttribute('aria-pressed', 'false');
    await expect(push.getByRole('alert')).toHaveCount(0);
    await recipient.click();
    await expect(note).toHaveValue('');
    await push.locator('[data-sync-action="notify"]').click();
    await expect(push.getByRole('alert')).toContainText(disconnected.error);
    assert.deepEqual(submissions().at(-1).body, {
      sourceTaskId: second.id, taskIds: [task.id], mode: 'notify', expectedNotificationIds: { first: 'updated' },
    });
    pushAhead.add(third);
    pushFailure = undefined;
    task.pendingManuscriptSync = null;
    await refreshTargets();
    await expect(recipient).toHaveAttribute('aria-pressed', 'false');
    await recipient.click();
  }
  for (const resolution of ['first conflict', 'new edit', 'conflict', 'before', 'after']) {
    const resolveBeforeSubmit = resolution === 'before';
    if (resolution === 'after') {
      pushAhead.add(task);
      pushAhead.add(third);
      snapshot.manuscriptRevision++;
      await select(second);
      await recipient.click();
    }
    await note.fill('C only: revise intro');
    if (resolution !== 'first conflict') {
      const initial = discoveries();
      await push.locator('[data-sync-action="notify"]').click();
      await expect.poll(discoveries).toBeGreaterThan(initial);
      await expect(push.getByRole('alert')).toContainText('Queue unavailable');
      await expect(recipient).toHaveAttribute('aria-pressed', 'true');
    }
    if (resolution === 'new edit' || resolution.endsWith('conflict')) {
      if (resolution.endsWith('conflict')) {
        pushConflict = true;
        pushAhead.add(task);
        snapshot.manuscriptRevision++;
        await select(second);
        await push.locator('[data-sync-action="notify"]').click();
        await expect(push.getByRole('alert')).toContainText('Overlapping edits');
        assert.deepEqual(submissions().at(-1).body.expectedNotificationIds, resolution === 'first conflict' ? undefined : { first: 'batch' });
        await expect(note).toHaveValue('C only: revise intro');
        pushConflict = false;
        task.pendingManuscriptSync = { ...task.pendingManuscriptSync, notifyPending: true, revision: 'updated', note: 'Check second edit' };
      } else task.pendingManuscriptSync = null;
      pushAhead.add(task);
      await refreshTargets();
      await refreshTargets();
      await expect(recipient).toHaveAttribute('aria-pressed', 'false');
      await expect(push.getByRole('alert')).toHaveCount(0);
      await recipient.click();
      await expect(note).toHaveValue('');
      task.pendingManuscriptSync = null;
      await refreshTargets();
      continue;
    }
    await recipient.click();
    await push.locator('[data-sync-target="third"]').click();
    await expect(note).toHaveValue('');
    await note.fill('B only: revise methods');
    if (resolveBeforeSubmit) {
      task.pendingManuscriptSync = null;
      await select(second);
      await expect(recipient).toHaveCount(0);
      await expect(push.getByRole('alert')).toHaveCount(0);
      await expect(push.locator('[data-sync-target="third"]')).toHaveAttribute('aria-pressed', 'true');
      await expect(note).toHaveValue('B only: revise methods');
    }
    await push.locator('[data-sync-action="notify"]').click();
    await expect(push.getByRole('status')).toContainText('Synced and notified 1 task');
    assert.deepEqual(submissions().at(-1).body,
      { sourceTaskId: second.id, taskIds: [third.id], mode: 'notify', note: 'B only: revise methods' });
  }
  for (let i = 0; i < 2; i++) {
    const count = discoveries();
    snapshot.manuscriptRevision++;
    await select(second);
    await expect.poll(discoveries).toBeGreaterThan(count);
  }
  await expect(recipient).toHaveAttribute('aria-pressed', 'false');
  await expect(push.getByRole('alert')).toContainText('Clarify the paper — Queue unavailable');
  await recipient.click();
  for (const replacement of [undefined, 'C only: shorten intro']) {
    if (replacement) await note.fill(replacement);
    const count = submissions().length;
    await push.locator('[data-sync-action="notify"]').click();
    await expect.poll(() => submissions().length).toBeGreaterThan(count);
    assert.deepEqual(submissions().at(-1).body,
      { sourceTaskId: second.id, taskIds: [task.id], mode: 'notify', expectedNotificationIds: { first: 'batch' }, ...(replacement && { note: replacement }) });
  }
  await recipient.click();
  // Retry from another client changes only the saved notification.
  task.pendingManuscriptSync = null;
  await select(second);
  await expect(recipient).toHaveCount(0);
  await expect(push.getByRole('alert')).toHaveCount(0);
  await expect(push).toHaveCount(0);
  pushAhead.add(task);
  snapshot.manuscriptRevision++;
  await select(second);
  await expect(recipient).toHaveAttribute('aria-pressed', 'false');
  await recipient.click();
  await note.fill('Unsent draft');
  await push.locator('[data-sync-action="context"]').click();
  await expect(push.getByRole('status')).toContainText('Synced to 1 task');
  assert.deepEqual(submissions().at(-1).body, { sourceTaskId: second.id, taskIds: [task.id], mode: 'context' });
  await push.getByRole('button', { name: 'Dismiss' }).click();
  await expect(push).toHaveCount(0);
  await expect(input).toHaveValue('');
  for (const edit of [false, true]) {
    task.pendingManuscriptSync = null;
    pushAhead.add(task);
    snapshot.manuscriptRevision++;
    await select(second);
    await recipient.click();
    await expect(note).toHaveValue('');
    const notify = push.locator('[data-sync-action="notify"]');
    if (edit) await note.fill('C only: revise intro');
    const initial = discoveries();
    await notify.click();
    await expect.poll(discoveries).toBeGreaterThan(initial);
    await expect(push.getByRole('alert')).toContainText('Queue unavailable');
    if (!edit) {
      assert.equal('note' in submissions().at(-1).body, false);
      await note.fill('C only: revise intro');
    }
    task.pendingManuscriptSync = { ...task.pendingManuscriptSync, revision: 'updated', note: 'Check second edit' };
    if (edit) pushAhead.add(task);
    const count = discoveries();
    await notify.click();
    await expect.poll(discoveries).toBeGreaterThan(count);
    assert.deepEqual(submissions().at(-1).body.expectedNotificationIds, { first: 'batch' });
    assert.equal(submissions().at(-1).body.note, 'C only: revise intro');
    assert.equal(task.pendingManuscriptSync.note, 'Check second edit');
    await expect(push.getByRole('alert')).toHaveCount(0);
    if (edit) {
      await expect(recipient).toHaveAttribute('aria-pressed', 'false');
      await recipient.click();
      await expect(note).toHaveValue('');
    } else await expect(recipient).toHaveCount(0);
  }
  task.pendingManuscriptSync = null;
  pushAhead.clear();
  await input.fill('Shorten the slides.');
  await input.press('Enter');
  await expect(input).toHaveValue('');
  assert.equal(requests.find(request => request.route === '/api/tasks/second/messages')?.body.text, 'Shorten the slides.');
  await select(task);
  await expect(input).toHaveValue('Keep this draft for the paper.');
  await select({ ...second, status: 'uncertain', error: 'The last review request could not be confirmed.' });
  await page.getByRole('button', { name: 'Check status', exact: true }).click();
  assert.ok(requests.some(request => request.route === '/api/tasks/second/reconcile'));
  await select({ ...second, status: 'failed', error: 'Could not prepare the task.', preparation: { stage: 'failed' } });
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  assert.ok(requests.some(request => request.route === '/api/tasks/second/prepare'));
  await select(task);
  await page.getByRole('button', { name: 'Review', exact: true }).click();
  assert.equal(requests.find(request => request.command === 'papilot.review')?.taskId, task.id);
  await page.screenshot({ path: path.join(artifacts, 'chat-dark.png') });
  failItems = true;
  await expect(page.getByText('Conversation unavailable', { exact: true })).toBeVisible();
  failItems = false;
  await expect(page.getByText('Conversation unavailable', { exact: true })).toHaveCount(0);
  await expect(input).toHaveValue('Keep this draft for the paper.');
  await page.evaluate(() => { document.body.className = 'vscode-light'; for (const [key, value] of Object.entries({ 'editor-background': '#ffffff', 'sideBar-background': '#f3f3f3', 'input-background': '#ffffff', 'editorWidget-background': '#f3f3f3', foreground: '#333333', descriptionForeground: '#616161' })) document.documentElement.style.setProperty('--vscode-' + key, value); });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.setViewportSize({ width: 700, height: 850 });
  await page.screenshot({ path: path.join(artifacts, 'chat-light.png') });
  taskPdf = true;
  await page.setViewportSize({ width: 1000, height: 850 });
  await page.goto(`http://127.0.0.1:${app.server.address().port}/task-pdf`);
  await page.evaluate(colors => { for (const [key, value] of Object.entries(colors)) document.documentElement.style.setProperty('--vscode-' + key, value); }, colors);
  const sourceMark = page.locator('[data-page-number="2"] .problem-flash');
  await expect(sourceMark).toHaveCSS('position', 'absolute');
  await expect(sourceMark).toBeInViewport();
  await expect(page.getByRole('button', { name: 'New task', exact: true })).toHaveCount(0);
  await page.screenshot({ path: path.join(artifacts, 'task-source-in-pdf.png') });
  const sendPdf = (pdf, place) => page.evaluate(data => window.dispatchEvent(new MessageEvent('message', { data })), {
    type: 'state', view: { kind: 'taskPdf', id: task.id }, pdf, place,
  });
  let releaseSlow;
  const slow = new Promise(resolve => { releaseSlow = resolve; });
  await page.route('**/fixture.pdf?slow=1', async route => { await slow; await route.abort().catch(() => {}); });
  try {
    const requested = page.waitForRequest('**/fixture.pdf?slow=1');
    await sendPdf('/fixture.pdf?slow=1', { key: 'slow-build', at: 2, place: { page: 1, rect: [0.2, 0.2, 0.5, 0.25] } });
    await requested;
    await sendPdf('/replacement.pdf');
    await expect(page.locator('.pdfViewer .page')).toHaveCount(26);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(page.locator('.problem-flash')).toHaveCount(0);
  } finally { releaseSlow(); }
  assert.deepEqual(errors, []);
  console.log('Conversation and task PDF passed: independent drafts, task-bound review, send, recovery, themes and source placement. Screenshots: ' + artifacts);
} finally { await browser.close(); await app.close(); }
