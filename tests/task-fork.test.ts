import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/server/store.ts';
import { Workspace } from '../src/server/workspace.ts';
import { Manuscripts } from '../src/server/manuscript.ts';
import { buildApp, gitQueue } from '../src/server/app.ts';
import { Updates } from '../src/server/updates.ts';
import { Diagnostics } from '../src/server/diagnostics.ts';
import { Codex } from '../src/server/codex.ts';
import type { ReviewClient } from '../src/server/review.ts';
import { AGENT_IDS, type Run, type Task, type TimelineItem } from '../src/shared.ts';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
async function flushTurns(count = 8) {
  for (let i = 0; i < count; i++) await tick();
}

const LOCAL = { host: '127.0.0.1:7274' };
const emptyFeedback = { cursor: 0, feedback: [] };
const reviewSummary = { state: 'reviewing', round: 1, counts: { pending: 0 } };

class FakeCodex extends EventEmitter {
  permissionOptions = Codex.prototype.permissionOptions;
  closeThread = Codex.prototype.closeThread;
  async taskPermissionConfig(value: string, _cwd: string) {
    return {
      thread: { sandbox: value === 'full' ? 'danger-full-access' : 'workspace-write', approvalPolicy: value === 'full' ? 'never' : 'on-request' },
      turn: { sandboxPolicy: { type: value === 'full' ? 'dangerFullAccess' : 'workspaceWrite' }, approvalPolicy: value === 'full' ? 'never' : 'on-request' },
    };
  }
  ready = true;
  turnSeq = 0;
  threadSeq = 0;
  calls: { method: string; params: any }[] = [];
  async request(method: string, params: any) {
    if (method === 'thread/start' && params?.ephemeral) return { thread: { id: 'ephemeral-thread' } };
    if (params?.threadId === 'ephemeral-thread') {
      if (method === 'turn/start') return { turn: { id: 'ephemeral-turn' } };
      return {};
    }
    this.calls.push({ method, params });
    if (method === 'turn/start') return { turn: { id: `turn-${++this.turnSeq}` } };
    if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: `thread-${++this.threadSeq}` } };
    if (method === 'turn/interrupt') return { ok: true };
    return {};
  }
  respond() {}
  reject() {}
  close() { this.ready = false; }
}

async function createForkFixture() {
  const store = new Store(':memory:');
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-fork-'));
  fs.writeFileSync(path.join(dist, 'index.html'), '<html>app</html>');
  const codex = new FakeCodex();
  const review: ReviewClient = {
    url: 'http://127.0.0.1:9',
    token: 'review-token',
    get: async route => (
      route.includes('/feedback')
        ? emptyFeedback
        : route.includes('/jobs/')
          ? { status: 'done', outcome: 'unchanged' }
          : reviewSummary
    ) as any,
    post: async (route, body: any) => {
      if (route === '/api/tasks') return { worktree: `/tmp/worktrees/${body.name}`, deferred: true } as any;
      if (route.endsWith('/publish')) return { job: 'job-1' } as any;
      return reviewSummary as any;
    },
  };
  const agents = Object.fromEntries(AGENT_IDS.filter(id => id !== 'codex').map(id => [id, new FakeCodex() as unknown as Codex]));
  const workspace = new Workspace(store, codex as unknown as Codex, async () => review, agents);
  workspace.runtime.authenticated = true;

  store.saveProject({ id: 'paper-1', name: 'Paper 1', path: '/unused/paper-1', createdAt: 1 });
  store.saveProject({ id: 'paper-2', name: 'Paper 2', path: '/unused/paper-2', createdAt: 2 });

  const baseTask: Task = {
    id: 'source-task-000001',
    projectId: 'paper-1',
    name: 'p-source',
    title: 'Refine evaluation section',
    instructions: 'Improve Section 4.',
    worktree: '/tmp/worktrees/p-source',
    threadId: 'thread-source',
    turnId: null,
    agent: 'codex',
    model: 'gpt-5.3-codex',
    effort: 'medium',
    status: 'idle',
    createdAt: 1000,
    updatedAt: 5000,
    feedbackCursor: 0,
    error: null,
    review: null,
  };
  store.saveTask(baseTask);
  (workspace as any).loaded.add('thread-source');

  const updates = new Updates({ root: process.cwd(), data: dist, version: '9.9.9', port: 7274, supported: true, busy: () => true, shutdown() {}, latest: async () => '9.9.9', install: async () => '/unused' });
  const diagnostics = new Diagnostics(async () => ({ version: '9.9.9', ok: true, checks: [] }));
  const listener = { kind: 'local' as const, port: 7274, publicOrigin: 'https://mini.example.ts.net:8443', owner: 'owner@example' };
  const app = await buildApp({
    store,
    workspace,
    updates,
    diagnostics,
    systemRequirements: async () => ({ platform: 'linux', checks: [] }),
    manuscripts: new Manuscripts(),
    csrf: 'fork-csrf',
    serialGit: gitQueue(),
    dist,
    version: '9.9.9',
    connectReview: async () => review,
    listener,
  });
  const state = (await app.inject({ url: '/api/state', headers: LOCAL })).json();
  const headers = { ...LOCAL, origin: 'http://127.0.0.1:7274', 'x-papilot-token': state.csrf };

  const completeTurn = (threadId: string, turnId: string, status: 'completed' | 'interrupted' | 'failed' = 'completed') =>
    (workspace as any).notification({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status } } });

  return {
    store,
    codex,
    workspace,
    app,
    headers,
    baseTask,
    completeTurn,
    async close() {
      updates.close();
      await app.close();
      workspace.close();
      store.close();
      fs.rmSync(dist, { recursive: true, force: true });
    },
  };
}

function seedTwoTurns(store: Store, taskId: string) {
  const r1: Run = {
    id: 'run-1',
    taskId,
    requestKey: 'rk-1',
    turnId: 't1',
    prompt: 'First user prompt',
    status: 'completed',
    createdAt: 1000,
    startedAt: 1010,
    finishedAt: 2000,
  };
  const r2: Run = {
    id: 'run-2',
    taskId,
    requestKey: 'rk-2',
    turnId: 't2',
    prompt: 'Second user prompt',
    status: 'completed',
    createdAt: 3000,
    startedAt: 3010,
    finishedAt: 4000,
  };
  store.saveRun(r1);
  store.saveRun(r2);

  const items: TimelineItem[] = [
    { id: 'run-1', taskId, type: 'user', text: 'First user prompt', createdAt: 1000 },
    { id: `${taskId}:t1:tool-parent`, taskId, type: 'tool', text: 'delegate', status: 'completed', createdAt: 1200 },
    { id: `${taskId}:t1:tool-child`, taskId, type: 'tool', text: 'substep', status: 'completed', createdAt: 1300, parent: `${taskId}:t1:tool-parent` },
    { id: `${taskId}:t1:orphan-child`, taskId, type: 'tool', text: 'orphan', status: 'completed', createdAt: 1400, parent: `${taskId}:missing:parent` },
    { id: `${taskId}:t1:a1`, taskId, type: 'assistant', text: 'First assistant answer.', status: 'inProgress', createdAt: 1500 },
    { id: 'run-2', taskId, type: 'user', text: 'Second user prompt', createdAt: 3000 },
    { id: `${taskId}:t2:a2`, taskId, type: 'assistant', text: 'Second assistant answer.', status: 'completed', createdAt: 3500 },
  ];
  for (const item of items) store.saveItem(item);
}

test('POST /api/tasks/:id/fork slices items & runs by itemId, remaps valid parents, omits dangling parents, and sets fork restart + handoff', async () => {
  const f = await createForkFixture();
  try {
    seedTwoTurns(f.store, f.baseTask.id);
    const forkId = 'forked-task-item-01';
    const res = await f.app.inject({
      method: 'POST',
      url: `/api/tasks/${f.baseTask.id}/fork`,
      headers: f.headers,
      payload: { itemId: `${f.baseTask.id}:t1:a1`, id: forkId, title: 'Branch from turn 1' },
    });
    assert.equal(res.statusCode, 200);
    const forked = res.json() as Task;
    assert.equal(forked.id, forkId);
    assert.equal(forked.title, 'Branch from turn 1');
    assert.deepEqual(forked.restart, { taskId: f.baseTask.id, kind: 'fork' });
    assert.equal(forked.handoff, true);

    await flushTurns();
    const settled = f.store.task(forkId);
    assert.equal(settled.status, 'idle');
    assert.equal(settled.preparation, null);

    const forkedItems = f.store.items(forkId);
    assert.equal(forkedItems.length, 5);
    assert.equal(forkedItems[0].type, 'user');
    assert.equal(forkedItems[0].text, 'First user prompt');

    // Valid in-slice parent is remapped to the new task's cloned parent ID.
    const parentItem = forkedItems.find(i => i.text === 'delegate')!;
    const childItem = forkedItems.find(i => i.text === 'substep')!;
    assert.equal(childItem.parent, parentItem.id);
    assert.ok(parentItem.id.startsWith(`${forkId}:`));

    // Dangling parent outside slicedItems is omitted cleanly.
    const orphanItem = forkedItems.find(i => i.text === 'orphan')!;
    assert.equal(orphanItem.parent, undefined);

    // inProgress assistant status is normalized to completed.
    const assistantItem = forkedItems.find(i => i.type === 'assistant')!;
    assert.equal(assistantItem.status, 'completed');
    assert.equal(assistantItem.text, 'First assistant answer.');

    // Only turn 1 run is cloned (turn 2 excluded).
    const forkedRuns = f.store.runs().filter(r => r.taskId === forkId);
    assert.equal(forkedRuns.length, 1);
    assert.equal(forkedRuns[0].prompt, 'First user prompt');

    // Sending the first new message on the forked task delivers accurate fresh-worktree handoff context.
    await f.workspace.enqueue(forkId, 'Explore an alternative proof.', 'rk-fork-next', false);
    await flushTurns();
    const turnStart = f.codex.calls.find(call => call.method === 'turn/start');
    assert.ok(turnStart, 'Expected turn/start call on forked task');
    const deliveredText: string = turnStart.params.input[0].text;
    assert.match(deliveredText, /forked from an earlier conversation/i);
    assert.match(deliveredText, /fresh worktree from the repository's current manuscript state/i);
    assert.doesNotMatch(deliveredText, /already contains the files as that session left them/i);
    assert.match(deliveredText, /First user prompt/);
    assert.match(deliveredText, /First assistant answer\./);
    assert.match(deliveredText, /Explore an alternative proof\./);
  } finally {
    await f.close();
  }
});

test('POST /api/tasks/:id/fork supports beforeItemId slicing and omits handoff when empty', async () => {
  const f = await createForkFixture();
  try {
    seedTwoTurns(f.store, f.baseTask.id);

    // Fork strictly before turn 2 -> keeps turn 1 with handoff: true
    const beforeT2 = await f.app.inject({
      method: 'POST',
      url: `/api/tasks/${f.baseTask.id}/fork`,
      headers: f.headers,
      payload: { beforeItemId: 'run-2', id: 'forked-before-t2-01' },
    });
    assert.equal(beforeT2.statusCode, 200);
    assert.equal(beforeT2.json().handoff, true);
    assert.equal(f.store.items('forked-before-t2-01').length, 5);
    assert.equal(f.store.runs().filter(r => r.taskId === 'forked-before-t2-01').length, 1);

    // Fork strictly before the very first item -> empty history, no handoff
    const beforeT1 = await f.app.inject({
      method: 'POST',
      url: `/api/tasks/${f.baseTask.id}/fork`,
      headers: f.headers,
      payload: { beforeItemId: 'run-1', id: 'forked-before-t1-01' },
    });
    assert.equal(beforeT1.statusCode, 200);
    assert.equal(beforeT1.json().handoff, undefined);
    assert.equal(f.store.items('forked-before-t1-01').length, 0);
    assert.equal(f.store.runs().filter(r => r.taskId === 'forked-before-t1-01').length, 0);
  } finally {
    await f.close();
  }
});

test('POST /api/tasks/:id/fork enforces idempotency and rejects invalid/conflicting requests with 400/404/409', async () => {
  const f = await createForkFixture();
  try {
    seedTwoTurns(f.store, f.baseTask.id);

    // 400 when both itemId and beforeItemId are supplied
    const bothRes = await f.app.inject({
      method: 'POST',
      url: `/api/tasks/${f.baseTask.id}/fork`,
      headers: f.headers,
      payload: { itemId: `${f.baseTask.id}:t1:a1`, beforeItemId: 'run-2' },
    });
    assert.equal(bothRes.statusCode, 400);

    // 404 when itemId or beforeItemId does not exist
    const missingItem = await f.app.inject({
      method: 'POST',
      url: `/api/tasks/${f.baseTask.id}/fork`,
      headers: f.headers,
      payload: { itemId: 'does-not-exist' },
    });
    assert.equal(missingItem.statusCode, 404);

    const missingBefore = await f.app.inject({
      method: 'POST',
      url: `/api/tasks/${f.baseTask.id}/fork`,
      headers: f.headers,
      payload: { beforeItemId: 'does-not-exist' },
    });
    assert.equal(missingBefore.statusCode, 404);

    // 400 for review and citation check tasks
    f.store.saveTask({ ...f.baseTask, id: 'review-task-000001', mode: 'review' });
    const reviewFork = await f.app.inject({
      method: 'POST',
      url: '/api/tasks/review-task-000001/fork',
      headers: f.headers,
      payload: {},
    });
    assert.equal(reviewFork.statusCode, 400);

    f.store.saveTask({ ...f.baseTask, id: 'citations-task-001', mode: 'citations' });
    const citationsFork = await f.app.inject({
      method: 'POST',
      url: '/api/tasks/citations-task-001/fork',
      headers: f.headers,
      payload: {},
    });
    assert.equal(citationsFork.statusCode, 400);

    // 409 for deleting or preparing source tasks
    f.store.saveTask({ ...f.baseTask, id: 'deleting-task-0001', status: 'deleting' });
    const deletingFork = await f.app.inject({
      method: 'POST',
      url: '/api/tasks/deleting-task-0001/fork',
      headers: f.headers,
      payload: {},
    });
    assert.equal(deletingFork.statusCode, 409);

    f.store.saveTask({ ...f.baseTask, id: 'preparing-task-001', status: 'preparing', preparation: {} });
    const preparingFork = await f.app.inject({
      method: 'POST',
      url: '/api/tasks/preparing-task-001/fork',
      headers: f.headers,
      payload: {},
    });
    assert.equal(preparingFork.statusCode, 409);

    // Idempotent retry with same id & same source task succeeds and returns the same task
    const idempotentId = 'idempotent-fork-001';
    const first = await f.app.inject({
      method: 'POST',
      url: `/api/tasks/${f.baseTask.id}/fork`,
      headers: f.headers,
      payload: { itemId: `${f.baseTask.id}:t1:a1`, id: idempotentId },
    });
    assert.equal(first.statusCode, 200);
    const retry = await f.app.inject({
      method: 'POST',
      url: `/api/tasks/${f.baseTask.id}/fork`,
      headers: f.headers,
      payload: { itemId: `${f.baseTask.id}:t1:a1`, id: idempotentId },
    });
    assert.equal(retry.statusCode, 200);
    assert.equal(retry.json().id, idempotentId);

    // 409 when reusing an existing task ID that belongs to a different source task (same project)
    f.store.saveTask({ ...f.baseTask, id: 'other-source-00001', name: 'p-other' });
    const conflictDifferentSource = await f.app.inject({
      method: 'POST',
      url: '/api/tasks/other-source-00001/fork',
      headers: f.headers,
      payload: { id: idempotentId },
    });
    assert.equal(conflictDifferentSource.statusCode, 409);

    // 409 when reusing an existing non-fork task ID (including restart or plain task)
    f.store.saveTask({ ...f.baseTask, id: 'restarted-task-001', restart: { taskId: f.baseTask.id } });
    const conflictRestart = await f.app.inject({
      method: 'POST',
      url: `/api/tasks/${f.baseTask.id}/fork`,
      headers: f.headers,
      payload: { id: 'restarted-task-001' },
    });
    assert.equal(conflictRestart.statusCode, 409);

    const conflictUnrelated = await f.app.inject({
      method: 'POST',
      url: `/api/tasks/${f.baseTask.id}/fork`,
      headers: f.headers,
      payload: { id: 'other-source-00001' },
    });
    assert.equal(conflictUnrelated.statusCode, 409);

    // 409 when reusing an existing task ID from another project
    f.store.saveTask({ ...f.baseTask, id: 'paper2-task-000001', projectId: 'paper-2' });
    const conflictOtherProject = await f.app.inject({
      method: 'POST',
      url: `/api/tasks/${f.baseTask.id}/fork`,
      headers: f.headers,
      payload: { id: 'paper2-task-000001' },
    });
    assert.equal(conflictOtherProject.statusCode, 409);
  } finally {
    await f.close();
  }
});

test('steer enqueue and promoteQueuedRun persist meta.intent (steer & promoted_queued_to_steer)', async () => {
  const f = await createForkFixture();
  try {
    // Start an initial active turn
    await f.workspace.enqueue(f.baseTask.id, 'Initial active turn', 'rk-init', false);
    await flushTurns();
    const activeTurn = f.store.task(f.baseTask.id).turnId;
    assert.ok(activeTurn, 'Initial turn should be running');

    // Direct steer behind active turn persists meta.intent = 'steer' on the run, and preserves it on the timeline item once started
    const steerRun = await f.workspace.enqueue(f.baseTask.id, 'Steer immediately', 'rk-steer', false, { dispatch: 'steer' });
    assert.equal(steerRun.meta?.intent, 'steer');

    // Complete initial turn, let steer turn start and persist its user timeline item
    f.completeTurn('thread-source', activeTurn, 'interrupted');
    await flushTurns();
    const steerItem = f.store.items(f.baseTask.id).find(item => item.id === steerRun.id);
    assert.ok(steerItem);
    assert.equal(steerItem.meta?.intent, 'steer');
    const secondTurn = f.store.task(f.baseTask.id).turnId;
    assert.ok(secondTurn && secondTurn !== activeTurn);

    // Queue a follow-up behind active turn (no steer intent yet), then promote to steer
    const queuedRun = await f.workspace.enqueue(f.baseTask.id, 'Queued then promoted', 'rk-queued', false, { dispatch: 'queue' });
    assert.equal(queuedRun.meta?.intent, undefined);
    await f.workspace.promoteQueuedRun(f.baseTask.id, queuedRun.id);

    const promotedRun = f.store.runs().find(r => r.id === queuedRun.id)!;
    assert.equal(promotedRun.meta?.intent, 'promoted_queued_to_steer');

    // Finish active turn so promoted run starts and writes its user timeline item with meta.intent preserved
    f.completeTurn('thread-source', secondTurn, 'interrupted');
    await flushTurns();
    const promotedItem = f.store.items(f.baseTask.id).find(item => item.id === queuedRun.id);
    assert.ok(promotedItem);
    assert.equal(promotedItem.meta?.intent, 'promoted_queued_to_steer');
  } finally {
    await f.close();
  }
});
