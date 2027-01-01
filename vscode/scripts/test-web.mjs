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
const errors = [], requests = [], uploads = [];
page.on('pageerror', error => errors.push(error.message));
const task = { id: 'first', projectId: 'project', document: 'paper/main.tex', name: 'first', title: 'Clarify the paper', instructions: '', worktree: '/tmp/first', threadId: null, turnId: null, model: null, agent: 'codex', status: 'reviewing', createdAt: 1, updatedAt: 1, feedbackCursor: 0, error: null, review: null };
const second = { ...task, worktree: '/tmp/second', id: 'second', name: 'second', title: 'Revise the slides', document: 'slides/main.tex' };
const runtime = { connected: true, authenticated: true, account: null, error: null, models: [{ id: 'test-model', name: 'Test model', isDefault: true, efforts: ['low', 'medium'], defaultEffort: 'medium' }] };
const snapshot = { version: 'test', supportsTaskSync: true, manuscriptRevision: 0, projects: [{ id: 'project', name: 'Project', path: '/tmp/test', createdAt: 1 }], tasks: [task, second], requests: [], runtime, runtimes: { codex: runtime } };
const attachment = { id: 'figure', projectId: task.projectId, name: 'figure.png', size: 1024, mime: 'image/png' };
const attachmentRoute = `/api/projects/${task.projectId}/attachments/${attachment.id}`, pageRoute = `/api/tasks/${task.id}/pages/view-0.png`;
const buildError = 'Wait for the current review build to finish before syncing.';
let pullResponse, added = 1, tree = 'tree-1';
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
  if (message.route.endsWith('/sync-manuscript') && message.body.mode === 'notify'
    && task.pendingManuscriptSync?.revision && message.body.expectedNotificationIds?.first !== task.pendingManuscriptSync.revision) {
    return { value: { taskId: task.id, status: 'stale', mode: 'notify', files: [] } };
  }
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
    if (!task.pendingManuscriptSync?.notifyPending && !message.body.expectedNotificationIds) {
      synced = true;
      task.lastSyncedAt = 10;
      task.pendingManuscriptSync = { id: 'sync', files: ['main.tex'], added: 1, removed: 0, notifyPending: true };
      return { status: 409, error: 'Queue unavailable' };
    }
    task.pendingManuscriptSync = null;
    return { value: { status: 'synced', notified: true } };
  }
  if (message.route === '/api/tasks/first/manuscript-updates' && previewResponse) return previewResponse;
  if (/\/manuscript-updates$/.test(message.route)) return { value: {
    ahead: !synced && selected.id === task.id && Boolean(snapshot.manuscriptRevision), tree, files: ['main.tex'], added, removed: 0,
    sources: second.delivery && !second.delivery.pending && second.delivery.mode !== 'branch' ? [{ taskId: second.id, title: second.title }] : [],
  } };
  if (message.route === '/api/projects/project/attachments') {
    const { name } = message.file;
    return new Promise(resolve => uploads.push(() => resolve({ value: { id: name, projectId: task.projectId, name, size: 4, mime: 'text/csv' } })));
  }
  if (message.route.endsWith('/discard')) return { value: {} };
  if (/\/messages$/.test(message.route)) return message.route === `/api/tasks/${selected.id}/messages`
    ? { value: selected } : { error: 'Inactive task', code: 'inactiveTask' };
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
  const syncButton = () => banner.locator('[data-sync-action="sync"]');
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
  await expect(banner.locator('[data-sync-action="diff"]')).toHaveCount(0);
  await expect(banner.locator('[data-sync-action="notify"]')).toHaveCount(0);
  await expect(page.locator('dialog[data-task-sync-dialog]')).toHaveCount(0);
  await expect(syncButton()).toHaveText('Sync');
  await page.screenshot({ animations: 'disabled', path: path.join(artifacts, 'chat-sync-banner.png') });
  await select({ ...task, status: 'uncertain' });
  await expect(syncButton()).toBeDisabled();
  second.delivery.mode = 'workspace';
  await select(task);
  await expect(syncButton()).toBeEnabled();
  await expect(banner).toContainText(second.title);
  // Dismiss hides the banner for the current update across task switches and resurfaces on newer manuscript edits.
  await banner.getByRole('button', { name: 'Dismiss' }).click();
  await expect(banner).toHaveCount(0);
  second.review = { state: 'done', round: 1, counts: { pending: 0 }, files: [] };
  await select({ ...second, worktree: snapshot.projects[0].path });
  await expect(page.getByText('Ready to revise slides/main.tex')).toBeVisible();
  await expect(page.locator('[data-task-sync-push]')).toHaveCount(0);
  assert.ok(!requests.some(request => /tasks\/second\/(manuscript-updates|sync-targets)/.test(request.route)));
  await select(task);
  await expect(banner).toHaveCount(0);
  tree = 'tree-2';
  snapshot.manuscriptRevision++;
  await select(task);
  await expect(banner).toBeVisible();
  await expect(input).toHaveValue('Keep this draft for the paper.');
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
    await syncButton().click();
    await expect(banner.getByRole('alert')).toHaveText(buildError);
    if (resolution === 'local') {
      building = false;
      await syncButton().click();
      await expect(chip.getByRole('button', { name: 'Notify agent', exact: true })).toBeVisible();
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
  await syncButton().click();
  await expect(chip).toBeVisible();
  await chip.getByRole('button', { name: 'Notify agent', exact: true }).click();
  await refreshPreview();
  await expect(chip.getByRole('alert')).toContainText('Queue unavailable');
  await page.screenshot({ path: path.join(artifacts, 'chat-sync-retry.png') });
  synced = false;
  await refreshPreview();
  await syncButton().click();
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
    { mode: 'context', sourceTaskId: second.id }, { mode: 'context', sourceTaskId: second.id },
    { mode: 'context', sourceTaskId: second.id }, { mode: 'context', sourceTaskId: second.id },
    { mode: 'context', sourceTaskId: second.id }, { mode: 'notify' },
    { mode: 'context', sourceTaskId: second.id }, { mode: 'notify', expectedNotificationIds: { first: 'sync' } },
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
    await retry.click();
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
    const pull = syncButton();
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
    recheck.resolve({ value: { ahead: true, tree: 'tree-10', files: ['main.tex'], added: 10, removed: 0 } });
    await expect(banner).toContainText('+10');
    previewResponse = undefined;
    pullResponse = undefined;
    synced = true;
  }
  await select(second);
  await expect(page.locator('[data-task-sync-push]')).toHaveCount(0);
  await expect(banner).toHaveCount(0);
  assert.ok(!requests.some(request => request.route?.endsWith('/sync-targets') || request.route === '/api/projects/project/sync-manuscript'));
  task.pendingManuscriptSync = null;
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
  // Only the selected task may post. Finish each upload at a known point
  // and wait for the attachment draft to observe the bridge response.
  const sent = () => requests.filter(request => request.route === '/api/tasks/first/messages');
  const notice = page.locator('.composer-notice');
  for (const action of ['edit', 'cancel', 'away']) {
    const name = action + '.csv', count = uploads.length;
    await input.fill('Use ' + name);
    await page.getByLabel('Choose attachments').setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from('a,b\n') });
    await expect.poll(() => uploads.length).toBe(count + 1);
    await input.press('Enter');
    await expect(notice).toBeVisible();
    await select(second);
    await expect(input).toHaveValue('');
    await expect(notice).toHaveCount(0);
    if (action !== 'away') {
      await select(task);
      await expect(input).toHaveValue('Use ' + name);
      await expect(notice).toBeVisible();
      if (action === 'edit') await input.fill('Use a different table');
      else await notice.getByRole('button', { name: 'Cancel' }).click();
      await expect(notice).toHaveCount(0);
    }
    uploads[count]();
    await page.waitForFunction(name => JSON.parse(localStorage.getItem('papilot:files:task:first') || '[]').some(file => file.name === name), name);
    assert.equal(sent().length, 0, action);
    if (action === 'away') {
      await select(task);
      await expect.poll(() => sent().length).toBe(1);
      await expect(input).toHaveValue('');
      assert.deepEqual(sent().map(request => [request.body.text, request.body.attachments]), [['Use away.csv', ['away.csv']]]);
      await expect(page.locator('.composer-attachments')).toHaveCount(0);
    } else {
      await expect(input).toHaveValue(action === 'edit' ? 'Use a different table' : 'Use ' + name);
      await page.getByRole('button', { name: 'Remove attachment ' + name }).click();
    }
  }
  // openTask has changed the host selection, but its state push is still
  // waiting for project data. The first attempt must never reach the backend.
  for (const action of ['edit', 'cancel', 'retry']) {
    const name = 'late-' + action + '.csv', count = uploads.length, before = sent().length;
    if (action === 'retry') {
      task.status = 'running';
      await select(task);
    }
    await input.fill('Use ' + name);
    await page.getByLabel('Choose attachments').setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from('a,b\n') });
    await expect.poll(() => uploads.length).toBe(count + 1);
    if (action === 'retry') {
      await page.getByRole('button', { name: 'Queue message' }).click({ modifiers: ['ControlOrMeta'] });
    } else await input.press('Enter');
    await expect(notice).toBeVisible();
    selected = second;
    uploads[count]();
    await expect.poll(() => sent().length).toBe(before + 1);
    await expect(notice).toBeVisible();
    if (action === 'retry') {
      assert.equal(sent()[before].body.dispatch, 'steer');
      await page.evaluate(() => {
        const key = 'papilot:follow-up-behavior';
        localStorage.setItem(key, 'steer');
        window.dispatchEvent(new StorageEvent('storage', { key }));
      });
      await expect(page.locator('[data-dispatch-mode]')).toHaveAttribute('data-dispatch-mode', 'steer');
    }
    if (action === 'edit') await input.fill('Changed my mind');
    if (action === 'cancel') await notice.getByRole('button', { name: 'Cancel' }).click();
    if (action !== 'retry') await expect(notice).toHaveCount(0);
    await select(second);
    await expect(input).toHaveValue('');
    assert.equal(sent().length, before + 1);
    await select(task);
    if (action === 'retry') {
      await expect.poll(() => sent().length).toBe(before + 2);
      await expect(input).toHaveValue('');
      assert.deepEqual(sent().at(-1).body, sent()[before].body, 'retry keeps the dispatch mode, request key and attachment');
      assert.deepEqual(sent().at(-1).body.attachments, [name]);
      await expect(page.locator('.composer-attachments')).toHaveCount(0);
    } else {
      await expect(input).toHaveValue(action === 'edit' ? 'Changed my mind' : 'Use ' + name);
      await expect(notice).toHaveCount(0);
      await page.getByRole('button', { name: 'Remove attachment ' + name }).click();
      assert.equal(sent().length, before + 1);
    }
  }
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
