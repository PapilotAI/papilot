import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/server/store.ts';
import { Workspace } from '../src/server/workspace.ts';
import { Codex } from '../src/server/codex.ts';
import { buildApp, gitQueue } from '../src/server/app.ts';
import type { ReviewClient } from '../src/server/review.ts';
import type { Manuscripts } from '../src/server/manuscript.ts';
import type { Annotation, Task } from '../src/shared.ts';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
async function flushTurns(count = 6) {
  for (let i = 0; i < count; i++) await tick();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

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
  calls: { method: string; params: any }[] = [];
  customHandler?: (method: string, params: any) => Promise<any>;
  async request(method: string, params: any) {
    this.calls.push({ method, params });
    if (this.customHandler) return this.customHandler(method, params);
    if (method === 'turn/start') return { turn: { id: `turn-${++this.turnSeq}` } };
    if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: 'thread-1' } };
    if (method === 'turn/interrupt') return { ok: true };
    return {};
  }
  respond() {}
  reject() {}
  close() { this.ready = false; }
}

function createFixture(options: {
  dbFile?: string;
  projectPath?: string;
  reviewHandler?: (method: string, route: string, body?: unknown) => Promise<any>;
} = {}) {
  const store = new Store(options.dbFile || ':memory:');
  const codex = new FakeCodex();
  const review: ReviewClient = {
    url: 'http://unused',
    token: 'test',
    get: async route => (
      options.reviewHandler
        ? options.reviewHandler('GET', route)
        : route.includes('/feedback')
          ? emptyFeedback
          : route.includes('/jobs/')
            ? { status: 'done', outcome: 'unchanged' }
            : reviewSummary
    ) as any,
    post: async (route, body) => (
      options.reviewHandler
        ? options.reviewHandler('POST', route, body)
        : route.endsWith('/publish')
          ? { job: 'job-1' }
          : reviewSummary
    ) as any,
  };
  const workspace = new Workspace(store, codex as unknown as Codex, async () => review);
  const projectPath = options.projectPath || '/unused';
  const task: Task = {
    id: 'task-1',
    projectId: 'paper-1',
    name: 'p-task',
    title: 'Queue test task',
    instructions: 'Edit abstract.',
    worktree: projectPath,
    threadId: 'thread-1',
    turnId: null,
    model: null,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    feedbackCursor: 0,
    error: null,
    review: null,
  };
  if (!store.findProject(task.projectId)) store.saveProject({ id: task.projectId, name: 'Paper', path: projectPath, createdAt: 1 });
  if (!store.findTask(task.id)) store.saveTask(task);
  (workspace as any).loaded.add('thread-1');
  workspace.runtime.authenticated = true;
  const completeTurn = (turnId: string, status: 'completed' | 'interrupted' | 'failed' = 'completed', error?: { message: string }) =>
    (workspace as any).notification({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: turnId, status, ...(error ? { error } : {}) } } });
  return {
    store,
    codex,
    workspace,
    task,
    completeTurn,
    close() { workspace.close(); store.close(); },
  };
}

test('idle immediate send preserves timeline behavior and does not populate queuedRuns', async () => {
  const f = createFixture();
  try {
    const run = await f.workspace.enqueue(f.task.id, 'Tighten section 1.', 'req-idle', false);
    assert.equal(run.queuedOnly, undefined);
    assert.equal(f.store.items(f.task.id).length, 1);
    assert.equal(f.store.items(f.task.id)[0]?.text, 'Tighten section 1.');
    const snapTask = f.workspace.snapshot().tasks.find(t => t.id === f.task.id);
    assert.equal(snapTask?.queuedRuns, undefined);
    await flushTurns();
    assert.equal(f.store.task(f.task.id).status, 'running');
    assert.equal(f.store.task(f.task.id).turnId, 'turn-1');
  } finally {
    f.close();
  }
});

test('multiple follow-ups queue cleanly behind active turn in FIFO order without polluting timeline until started', async () => {
  const f = createFixture();
  try {
    await f.workspace.enqueue(f.task.id, 'Initial turn', 'req-1', false);
    await flushTurns();
    assert.equal(f.store.task(f.task.id).turnId, 'turn-1');
    assert.equal(f.store.items(f.task.id).length, 1);

    const q1 = await f.workspace.enqueue(f.task.id, 'Follow-up A', 'req-2', false, { dispatch: 'queue' });
    const q2 = await f.workspace.enqueue(f.task.id, 'Follow-up B', 'req-3', false, { dispatch: 'queue' });
    const q3 = await f.workspace.enqueue(f.task.id, 'Follow-up C', 'req-4', false, { dispatch: 'queue' });

    assert.equal(q1.queuedOnly, true);
    assert.equal(q2.queuedOnly, true);
    assert.equal(q3.queuedOnly, true);
    assert.equal(f.store.items(f.task.id).length, 1, 'queued runs do not enter timeline until started');

    const queued = f.workspace.snapshot().tasks.find(t => t.id === f.task.id)?.queuedRuns ?? [];
    assert.deepEqual(queued.map(r => r.text), ['Follow-up A', 'Follow-up B', 'Follow-up C']);
    assert.equal(queued.every(r => r.editable), true);

    await f.completeTurn('turn-1', 'completed');
    await flushTurns();
    assert.equal(f.store.task(f.task.id).turnId, 'turn-2');
    assert.deepEqual(f.store.items(f.task.id).map(i => i.text), ['Initial turn', 'Follow-up A']);
    assert.deepEqual(
      f.workspace.snapshot().tasks.find(t => t.id === f.task.id)?.queuedRuns?.map(r => r.text),
      ['Follow-up B', 'Follow-up C'],
    );

    await f.completeTurn('turn-2', 'completed');
    await flushTurns();
    assert.equal(f.store.task(f.task.id).turnId, 'turn-3');
    assert.deepEqual(f.store.items(f.task.id).map(i => i.text), ['Initial turn', 'Follow-up A', 'Follow-up B']);
    assert.deepEqual(
      f.workspace.snapshot().tasks.find(t => t.id === f.task.id)?.queuedRuns?.map(r => r.text),
      ['Follow-up C'],
    );
  } finally {
    f.close();
  }
});

test('SQLite persists reordered queueOrder across Store/Workspace reopen', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-queue-persist-'));
  const dbFile = path.join(dir, 'state.sqlite');
  try {
    const f1 = createFixture({ dbFile });
    await f1.workspace.enqueue(f1.task.id, 'Active turn', 'req-1', false);
    await flushTurns();
    const a = await f1.workspace.enqueue(f1.task.id, 'Alpha', 'req-a', false);
    const b = await f1.workspace.enqueue(f1.task.id, 'Beta', 'req-b', false);
    const c = await f1.workspace.enqueue(f1.task.id, 'Gamma', 'req-c', false);
    f1.workspace.reorderQueuedRun(f1.task.id, c.id, { beforeRunId: a.id });
    f1.close();

    // Reopen fresh Store + Workspace from disk
    const f2 = createFixture({ dbFile });
    try {
      f2.store.recover();
      const snap = f2.workspace.snapshot().tasks.find(t => t.id === f2.task.id);
      assert.deepEqual(snap?.queuedRuns?.map(r => r.id), [c.id, a.id, b.id]);
      assert.deepEqual(snap?.queuedRuns?.map(r => r.text), ['Gamma', 'Alpha', 'Beta']);
    } finally {
      f2.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('editQueuedRun preserves skills and attachments and allows empty text when either exists', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-queue-skill-'));
  const skillDir = path.join(dir, '.papilot', 'skills', 'polish');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: Polish\ndescription: Polish prose\n---\nPolish the selected prose cleanly.');
  const f = createFixture({ projectPath: dir });
  try {
    await f.workspace.enqueue(f.task.id, 'Active turn', 'req-1', false);
    await flushTurns();
    const uploaded = await f.workspace.attachments.upload(f.task.projectId, 'notes.txt', Buffer.from('reference notes'));
    const q = await f.workspace.enqueue(f.task.id, 'Initial skill note', 'req-skill', false, {
      skill: { id: 'polish', name: 'Polish', description: 'Polish prose', hint: '', source: 'paper', order: 0, body: 'Polish the selected prose cleanly.' },
      attachments: [uploaded.id],
    });
    assert.equal(f.workspace.snapshot().tasks.find(t => t.id === f.task.id)?.queuedRuns?.[0]?.editable, true);

    // Edit text to empty string — allowed because skill + attachment remain!
    const cleared = f.workspace.editQueuedRun(f.task.id, q.id, '   ');
    assert.equal(cleared.displayText, '');
    assert.match(cleared.prompt, /Polish the selected prose cleanly/);
    assert.match(cleared.prompt, /notes\.txt/);

    // Edit text to new text — keeps skill + attachment!
    const updated = f.workspace.editQueuedRun(f.task.id, q.id, 'Focus on section 2.');
    assert.equal(updated.displayText, 'Focus on section 2.');
    assert.match(updated.prompt, /Polish the selected prose cleanly/);
    assert.match(updated.prompt, /Focus on section 2\./);
    assert.match(updated.prompt, /notes\.txt/);
  } finally {
    f.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deleteQueuedRun and interrupt release exclusive annotations and attachments without touching shared ones', async () => {
  const f = createFixture();
  try {
    const sharedNote: Annotation = {
      id: 'note-shared', projectId: f.task.projectId, key: 'k1', page: 0, rect: [0, 0, 1, 1],
      quote: 'Shared quote', comment: 'Shared comment', source: null, createdAt: 1,
    };
    const exclusiveNote1: Annotation = {
      id: 'note-ex-1', projectId: f.task.projectId, key: 'k1', page: 0, rect: [0, 0, 1, 1],
      quote: 'Exclusive 1', comment: 'Only in q1', source: null, createdAt: 2,
    };
    const exclusiveNote2: Annotation = {
      id: 'note-ex-2', projectId: f.task.projectId, key: 'k1', page: 0, rect: [0, 0, 1, 1],
      quote: 'Exclusive 2', comment: 'Only in q2', source: null, createdAt: 3,
    };
    f.store.saveAnnotation(sharedNote);
    f.store.saveAnnotation(exclusiveNote1);
    f.store.saveAnnotation(exclusiveNote2);

    await f.workspace.enqueue(f.task.id, 'Active turn', 'req-1', false, { notes: [sharedNote] });
    await flushTurns();

    const file1 = await f.workspace.attachments.upload(f.task.projectId, 'ex1.txt', Buffer.from('one'));
    const file2 = await f.workspace.attachments.upload(f.task.projectId, 'ex2.txt', Buffer.from('two'));
    const file1Path = f.workspace.attachments.path(file1);
    const file2Path = f.workspace.attachments.path(file2);

    const q1 = await f.workspace.enqueue(f.task.id, 'With ex1', 'req-q1', false, { notes: [exclusiveNote1], attachments: [file1.id] });
    await f.workspace.enqueue(f.task.id, 'With ex2', 'req-q2', false, { notes: [exclusiveNote2], attachments: [file2.id] });

    assert.equal(f.store.findAnnotation(f.task.projectId, exclusiveNote1.id)?.taskId, f.task.id);
    assert.equal(fs.existsSync(file1Path), true);

    // Deleting q1 releases exclusiveNote1 and removes file1, leaving sharedNote & exclusiveNote2 intact
    f.workspace.deleteQueuedRun(f.task.id, q1.id);
    assert.equal(f.store.findAnnotation(f.task.projectId, exclusiveNote1.id)?.taskId, undefined);
    assert.equal(fs.existsSync(file1Path), false);
    assert.equal(f.store.findAnnotation(f.task.projectId, sharedNote.id)?.taskId, f.task.id);
    assert.equal(f.store.findAnnotation(f.task.projectId, exclusiveNote2.id)?.taskId, f.task.id);

    // Pausing via interrupt() cancels q2 and releases exclusiveNote2 + file2 while keeping sharedNote claimed
    await f.workspace.interrupt(f.task.id);
    assert.equal(f.store.findAnnotation(f.task.projectId, exclusiveNote2.id)?.taskId, undefined);
    assert.equal(fs.existsSync(file2Path), false);
    assert.equal(f.store.findAnnotation(f.task.projectId, sharedNote.id)?.taskId, f.task.id);
  } finally {
    f.close();
  }
});

test('steer before turnId arrives and steer when turn/interrupt throws both succeed and drain', async () => {
  // Part 1: steer before turn/start resolves (no turnId yet -> sets this.steering)
  const f1 = createFixture();
  try {
    const startGate = deferred<{ turn: { id: string } }>();
    let turnCount = 0;
    f1.codex.customHandler = async (method) => {
      if (method === 'turn/start') {
        turnCount++;
        if (turnCount === 1) return startGate.promise;
        return { turn: { id: `turn-${turnCount}` } };
      }
      if (method === 'turn/interrupt') return { ok: true };
      return { thread: { id: 'thread-1' } };
    };
    await f1.workspace.enqueue(f1.task.id, 'Slow start turn', 'req-1', false);
    await tick(); await tick();
    assert.equal(f1.store.task(f1.task.id).turnId, null);

    // Steer while turn 1 has no turnId yet
    await f1.workspace.enqueue(f1.task.id, 'Pre-turnId steer', 'req-steer', false, { dispatch: 'steer' });
    assert.equal(f1.codex.calls.filter(c => c.method === 'turn/interrupt').length, 0);

    // Once turn/start resolves, startRun immediately issues turn/interrupt on turn-1
    startGate.resolve({ turn: { id: 'turn-1' } });
    await flushTurns();
    const interrupts = f1.codex.calls.filter(c => c.method === 'turn/interrupt');
    assert.equal(interrupts.length, 1);
    assert.equal(interrupts[0]!.params.turnId, 'turn-1');

    await f1.completeTurn('turn-1', 'interrupted');
    await flushTurns();
    assert.equal(f1.store.task(f1.task.id).turnId, 'turn-2');
    const starts = f1.codex.calls.filter(c => c.method === 'turn/start');
    assert.match(starts[1]!.params.input[0].text, /Pre-turnId steer/);
  } finally {
    f1.close();
  }

  // Part 2: steer when turn/interrupt rejects (benign turn-already-ended race) must NOT fail enqueue or block drain
  const f2 = createFixture();
  try {
    f2.codex.customHandler = async (method) => {
      if (method === 'turn/start') return { turn: { id: `turn-${++f2.codex.turnSeq}` } };
      if (method === 'turn/interrupt') throw new Error('Turn already completed');
      return { thread: { id: 'thread-1' } };
    };
    await f2.workspace.enqueue(f2.task.id, 'First turn', 'req-1', false);
    await flushTurns();
    const steered = await f2.workspace.enqueue(f2.task.id, 'Race steer', 'req-steer', false, { dispatch: 'steer' });
    assert.equal(steered.status, 'queued');

    // Completing turn-1 drains the steered run seamlessly
    await f2.completeTurn('turn-1', 'completed');
    await flushTurns();
    assert.equal(f2.store.task(f2.task.id).turnId, 'turn-2');
    const starts = f2.codex.calls.filter(c => c.method === 'turn/start');
    assert.match(starts[1]!.params.input[0].text, /Race steer/);
  } finally {
    f2.close();
  }
});

test('deleting a feedback-carrying queued run preserves feedbackCursor and keeps comments undelivered', async () => {
  const feedbackItems = [{ id: 5, kind: 'comment', body: 'Fix theorem proof' }];
  const f = createFixture({
    reviewHandler: async (_method, route) => {
      if (route.includes('/feedback')) {
        const after = Number(new URL(route, 'http://unused').searchParams.get('after'));
        const remaining = feedbackItems.filter(item => item.id > after);
        return { cursor: remaining.at(-1)?.id ?? after, feedback: remaining };
      }
      if (route.includes('/jobs/')) return { status: 'done', outcome: 'unchanged' };
      if (route.endsWith('/publish')) return { job: 'job-1' };
      return reviewSummary;
    },
  });
  try {
    await f.workspace.enqueue(f.task.id, 'Active turn', 'req-1', false);
    await flushTurns();

    // Queue run 1 captures feedback up to cursor 5
    const q1 = await f.workspace.enqueue(f.task.id, 'Address review', 'req-q1', true);
    assert.equal(q1.feedbackCursor, 5);
    // Queue run 2 arrives while no new feedback exists -> feedbackCursor must be undefined!
    const q2 = await f.workspace.enqueue(f.task.id, 'Plain follow-up', 'req-q2', true);
    assert.equal(q2.feedbackCursor, undefined);

    // Delete q1, then let q2 run -> task.feedbackCursor must remain 0 so comment #5 is NOT lost!
    f.workspace.deleteQueuedRun(f.task.id, q1.id);
    await f.completeTurn('turn-1', 'completed');
    await flushTurns();
    assert.equal(f.store.task(f.task.id).feedbackCursor, 0);
    await f.workspace.refresh(f.task.id);
    assert.equal(f.store.task(f.task.id).review?.unsent, 1);
  } finally {
    f.close();
  }
});

test('failed or interrupted task holds remaining queued runs instead of cascading, and promoteQueuedRun resumes explicitly', async () => {
  const f = createFixture();
  try {
    await f.workspace.enqueue(f.task.id, 'Initial turn', 'req-1', false);
    await flushTurns();
    const q1 = await f.workspace.enqueue(f.task.id, 'Queued after failure', 'req-q1', false);
    const q2 = await f.workspace.enqueue(f.task.id, 'Queued second', 'req-q2', false);

    // Turn 1 fails -> task stays failed, q1 does NOT auto-drain and erase the error!
    await f.completeTurn('turn-1', 'failed', { message: 'Model authentication failed.' });
    await flushTurns();
    assert.equal(f.store.task(f.task.id).status, 'failed');
    assert.equal(f.store.task(f.task.id).error, 'Model authentication failed.');
    assert.deepEqual(
      f.workspace.snapshot().tasks.find(t => t.id === f.task.id)?.queuedRuns?.map(r => r.id),
      [q1.id, q2.id],
    );
    assert.equal(f.codex.calls.filter(c => c.method === 'turn/start').length, 1);

    // Explicitly clicking "Send now" (promoteQueuedRun) on q2 resumes and runs q2!
    await f.workspace.promoteQueuedRun(f.task.id, q2.id);
    await flushTurns();
    assert.equal(f.store.task(f.task.id).status, 'running');
    assert.equal(f.store.task(f.task.id).turnId, 'turn-2');
    const starts = f.codex.calls.filter(c => c.method === 'turn/start');
    assert.match(starts[1]!.params.input[0].text, /Queued second/);
    assert.deepEqual(
      f.workspace.snapshot().tasks.find(t => t.id === f.task.id)?.queuedRuns?.map(r => r.id),
      [q1.id],
    );
  } finally {
    f.close();
  }
});

test('queue REST endpoints return 404/409 appropriately and validate PATCH payloads', async () => {
  const f = createFixture();
  const manuscripts = Object.assign(new EventEmitter(), {
    busyForUpdate: false,
    document: async () => 'main.tex',
    state: async () => ({ build: { key: '' }, annotations: [] }),
    refresh: async () => {},
  }) as unknown as Manuscripts;
  const app = await buildApp({
    listener: { kind: 'local', port: 4100, publicOrigin: 'http://127.0.0.1:4100', owner: 'local' },
    store: f.store,
    workspace: f.workspace,
    manuscripts,
    csrf: 'test-csrf',
    serialGit: gitQueue(),
    dist: null,
    version: '0.0.0-test',
  });
  const headers = { 'x-papilot-token': 'test-csrf', host: '127.0.0.1:4100', origin: 'http://127.0.0.1:4100' };
  const inject = (opts: { method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; url: string; payload?: Record<string, unknown> }) =>
    app.inject({ method: opts.method, url: opts.url, ...(opts.payload !== undefined ? { payload: opts.payload } : {}), headers, remoteAddress: '127.0.0.1' });
  try {
    const activeRun = await f.workspace.enqueue(f.task.id, 'Active turn', 'req-active', false);
    await flushTurns();

    // 404 for unknown task & unknown runId
    const missingTask = await inject({ method: 'DELETE', url: '/api/tasks/no-such-task/queue/no-such-run' });
    assert.equal(missingTask.statusCode, 404);
    const missingRun = await inject({ method: 'PATCH', url: `/api/tasks/${f.task.id}/queue/no-such-run`, payload: { text: 'Hi' } });
    assert.equal(missingRun.statusCode, 404);

    // 409 Conflict when trying to edit/delete/promote an already-running run
    const editRunning = await inject({ method: 'PATCH', url: `/api/tasks/${f.task.id}/queue/${activeRun.id}`, payload: { text: 'Too late' } });
    assert.equal(editRunning.statusCode, 409);
    const deleteRunning = await inject({ method: 'DELETE', url: `/api/tasks/${f.task.id}/queue/${activeRun.id}` });
    assert.equal(deleteRunning.statusCode, 409);

    // Queue two items
    const r1 = await inject({
      method: 'POST',
      url: `/api/tasks/${f.task.id}/messages`,
      payload: { text: 'HTTP queued 1', requestKey: 'http-1', dispatch: 'queue' },
    });
    assert.equal(r1.statusCode, 200);
    const run1 = r1.json();

    const r2 = await inject({
      method: 'POST',
      url: `/api/tasks/${f.task.id}/messages`,
      payload: { text: 'HTTP queued 2', requestKey: 'http-2', dispatch: 'queue' },
    });
    assert.equal(r2.statusCode, 200);
    const run2 = r2.json();

    // Reject missing or non-string text on PATCH
    const badPatch = await inject({ method: 'PATCH', url: `/api/tasks/${f.task.id}/queue/${run1.id}`, payload: { text: 123 } });
    assert.equal(badPatch.statusCode, 400);
    const missingTextPatch = await inject({ method: 'PATCH', url: `/api/tasks/${f.task.id}/queue/${run1.id}`, payload: {} });
    assert.equal(missingTextPatch.statusCode, 400);

    // Valid PATCH, reorder, DELETE, GET /api/state, POST promote
    const editRes = await inject({ method: 'PATCH', url: `/api/tasks/${f.task.id}/queue/${run1.id}`, payload: { text: 'HTTP queued 1 updated' } });
    assert.equal(editRes.statusCode, 200);
    assert.equal(editRes.json().run.displayText, 'HTTP queued 1 updated');

    const reorderRes = await inject({ method: 'POST', url: `/api/tasks/${f.task.id}/queue/${run2.id}/reorder`, payload: { direction: 'up' } });
    assert.equal(reorderRes.statusCode, 200);
    assert.deepEqual(reorderRes.json().queuedRuns.map((r: any) => r.id), [run2.id, run1.id]);

    const delRes = await inject({ method: 'DELETE', url: `/api/tasks/${f.task.id}/queue/${run1.id}` });
    assert.equal(delRes.statusCode, 200);

    const stateRes = await inject({ method: 'GET', url: '/api/state' });
    assert.equal(stateRes.statusCode, 200);
    assert.deepEqual(stateRes.json().tasks.find((t: Task) => t.id === f.task.id).queuedRuns.map((r: any) => r.id), [run2.id]);

    const promoteRes = await inject({ method: 'POST', url: `/api/tasks/${f.task.id}/queue/${run2.id}/promote`, payload: {} });
    assert.equal(promoteRes.statusCode, 200);
    assert.equal(f.codex.calls.filter(c => c.method === 'turn/interrupt').length, 1);
  } finally {
    await app.close();
    f.close();
  }
});
