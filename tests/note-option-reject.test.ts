import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Fixture, fakeRound, METHOD } from '../engine/tests/ts/helpers.ts';
import { createServer } from '../engine/src/server.ts';
import { Client } from '../engine/src/client.ts';
import { Store } from '../src/server/store.ts';
import { Workspace } from '../src/server/workspace.ts';
import { Manuscripts } from '../src/server/manuscript.ts';
import { buildApp, gitQueue } from '../src/server/app.ts';
import { noteOptionsKey } from '../src/server/note-options.ts';
import type { Codex } from '../src/server/codex.ts';
import type { Task } from '../src/shared.ts';

class Agent extends EventEmitter { ready = false; close() {} }
test('note decisions announce the final selection only at its boundary, and never compile the manuscript', async () => {
  const f = new Fixture(), engine = f.app(); await engine.ready;
  const task = engine.tasks.create('note-batch', 'Note batch', [], ['paper'], true);
  f.edit(task, METHOD, 'Method sentence 2.', 'Approach sentence 2.');
  f.edit(task, METHOD, 'Detail sentence 15.', 'Detail proposal 15.');
  const round = fakeRound(engine, task.name);
  const note = round.units.find(unit => unit.new_text === 'Approach')!, earlier = round.units.find(unit => unit.new_text === 'proposal')!;
  assert.equal(round.units.length, 2);
  const detail = { ...round, round: 1, units: round.units.map(unit => {
    const lines = engine.repo.blob(round.before, unit.file)!.toString().split('\n');
    return { ...unit, old_context: { text: lines[unit.old_start - 1], start: lines.slice(0, unit.old_start - 1).map(line => line + '\n').join('').length } };
  }), sections: [], loose: round.units.map(unit => ({ kind: 'change', units: [unit.id] })) };
  const server = createServer(engine); await server.listen({ host: '127.0.0.1', port: 0 });
  const transport = new Client(`http://127.0.0.1:${(server.server.address() as { port: number }).port}`, engine.csrf);
  engine.url = transport.url;
  let releaseBuild!: () => void, polledBuild!: () => void;
  const buildGate = new Promise<{ status: string; round: number }>(resolve => { releaseBuild = () => resolve({ status: 'done', round: 1 }); });
  const buildStarted = new Promise<void>(resolve => { polledBuild = resolve; });
  const client = { url: transport.url, token: transport.token, get: <T>(route: string) => {
    if (route === '/api/jobs/option-build') { polledBuild(); return buildGate as Promise<T>; }
    return route.includes('/rounds/') ? Promise.resolve(detail as T) : transport.get<T>(route);
  }, post: <T>(route: string, body?: unknown) => transport.post<T>(route, body) };
  const store = new Store(':memory:'), workspace = new Workspace(store, new Agent() as unknown as Codex, async () => client);
  const manuscripts = new Manuscripts(); let refreshes = 0, announced = 0;
  manuscripts.refresh = async () => { refreshes++; };
  manuscripts.predict = async () => {};
  manuscripts.document = async () => 'main.tex';
  // A completed selection is announced; the app then predicts what applying writes.
  workspace.on('decided', () => { announced++; });
  store.saveProject({ id: 'paper', name: 'Paper', path: f.root, createdAt: 1 });
  store.saveTask({ id: 'task', projectId: 'paper', name: task.name, title: task.title, worktree: task.worktree, instructions: '', deferred: true, status: 'reviewing', createdAt: 1, updatedAt: 1, feedbackCursor: 0, review: { round: 1 }, error: null } as Task);
  store.saveRun({ id: 'run', taskId: 'task', requestKey: 'run', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 1 });
  const originals = ['original', 'shared'].map(id => store.saveAnnotation({ id, projectId: 'paper', taskId: 'task', key: 'pdf', document: 'main.tex',
    page: 0, rect: [0, 0, 1, 1], source: null, comment: id, quote: 'Method', createdAt: 1 }));
  store.saveItem({ id: 'run', taskId: 'task', type: 'user', text: '', createdAt: 1, meta: { notes: originals.map(original => ({
    id: original.id, where: `${METHOD} line ${note.old_start}`, quote: original.quote, comment: original.comment })) } });
  const local = await buildApp({ listener: { kind: 'local', port: 7274, publicOrigin: '', owner: '' }, store, workspace, manuscripts, csrf: 'test-csrf', serialGit: gitQueue(), dist: null, version: 'test', connectReview: async () => client });
  const headers = { host: '127.0.0.1:7274', origin: 'http://127.0.0.1:7274', 'x-papilot-token': 'test-csrf', 'x-review-token': engine.csrf };
  const proxy = (route: string, payload: Record<string, unknown>) => local.inject({ method: 'POST', url: `/review/paper/api/tasks/${task.name}/${route}`, headers, payload });
  const choose = (payload: Record<string, unknown>) => local.inject({ method: 'POST', url: '/api/tasks/task/note-options', headers, payload: { key: 'run:0', round: 1, option: 'current', ...payload } });
  try {
    const first = await proxy('decide', { id: 'earlier', round: 1, changes: [earlier.id], action: 'accept' });
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(announced, 0, 'earlier proxy acceptance waits for the remaining note');
    const selection = await choose({});
    assert.equal(selection.statusCode, 200, selection.body);
    assert.equal((await choose({ id: 'invalid', round: 2, accept: true })).statusCode, 400);
    assert.equal(announced, 0, 'a selection or failed decision is not a selection boundary');
    for (const [index, action] of ['accept', 'reject'].entries()) {
      const response = await choose({ id: `final-${action}`, [action]: true });
      assert.equal(response.statusCode, 200, response.body);
      const copies = () => store.annotations('paper').filter(note => !note.taskId);
      assert.deepEqual(copies().map(note => note.comment), action === 'reject' ? ['original'] : []);
      if (action === 'reject') {
        const siblingReplay = await choose({ key: 'run:1', id: 'final-reject', reject: true });
        assert.equal(siblingReplay.statusCode, 400, 'An action ID is bound to the selected annotation, even when the edits match');
        assert.equal(copies().length, 1);
        const copy = copies()[0];
        assert.equal(response.json().noteReturn.undoReturnAt, copy.createdAt);
        assert.equal(response.json().noteReturn.annotation.id, copy.id);
        assert.equal(response.json().noteReturn.moved, true);
        const replay = await choose({ id: 'final-reject', reject: true });
        assert.equal(replay.json().noteReturn.undoReturnAt, copy.createdAt);
        assert.equal(replay.json().noteReturn.annotation.id, copy.id);
        assert.equal(replay.json().noteReturn.moved, false);
        // Separate decisions on a note's individual changes can be replayed in any order.
        store.returnAnnotation(copy, 'second-scoped-rejection');
        store.deleteAnnotation('paper', copy.id);
        assert.equal((await choose({ id: 'final-reject', reject: true })).json().noteReturn.returned, false);
        assert.deepEqual(copies(), [], 'A retried decision preserves an explicit undo of the return');
      }
      assert.equal(store.task('task').review?.counts.pending, 0);
      assert.equal(announced, index + 1, 'the confirmed final drawer decision completes the selection');
      const invalid = await choose({ id: `new-${action}`, [action]: true });
      assert.equal(invalid.statusCode, 400, invalid.body);
      assert.equal(announced, index + 1, 'a failed duplicate completes nothing');
      const undo = await proxy('undo', { id: `final-${action}` });
      assert.equal(undo.statusCode, 200, undo.body);
      assert.equal(announced, index + 1, 'undo reopens the selection');
    }
    // An accepted alternative finishes its decision in the engine build job,
    // after the drawer's HTTP response. Resuming that job must announce as well.
    store.updateTask('task', { status: 'building', pendingBuild: { requestId: 'option-save', job: 'option-build', runs: [], sendBack: false, restarts: 0 } });
    const building = workspace.resumeBuild('task'); await buildStarted;
    assert.equal(announced, 2, 'an unfinished option build does not complete the selection');
    await engine.review.decide(task.name, { id: 'built-option', round: 1, changes: [note.id], action: 'accept' });
    releaseBuild(); await building;
    assert.equal(store.task('task').status, 'reviewing');
    assert.equal(announced, 3, 'a confirmed option build completes the selection');
    assert.equal(refreshes, 0, 'deciding never compiles the manuscript; applying does');
    await transport.post(`/api/tasks/${task.name}/undo`, { id: 'built-option' });
    const scoped = { id: 'scope-reject', round: 1, changes: [note.id], action: 'reject', noteKey: 'run:1' };
    assert.equal((await proxy('decide', { ...scoped, changes: [earlier.id] })).statusCode, 400);
    const scopedResult = await proxy('decide', scoped);
    assert.equal(scopedResult.statusCode, 200, scopedResult.body);
    assert.equal(scopedResult.json().noteReturn?.returned, true);
    assert.deepEqual(store.annotations('paper').filter(copy => !copy.taskId).map(copy => copy.comment), ['shared']);
    const undoneScoped = await proxy('undo', { id: scoped.id });
    assert.equal(undoneScoped.statusCode, 200, undoneScoped.body);
    assert.equal(undoneScoped.json().noteReturns[0].key, 'run:1');
    assert.equal(undoneScoped.json().noteReturns[0].removed.originalId, 'shared');
    assert.match(f.read(METHOD, task.worktree), /Approach sentence 2\./, 'Undo restores the actual proposal in the task files');
    assert.equal(store.annotations('paper').filter(copy => !copy.taskId).length, 0);
    const manuallyReturned = (await local.inject({ method: 'POST', url: '/api/tasks/task/notes/shared/return', headers, payload: {} })).json();
    assert.equal(manuallyReturned.comment, 'shared');
    const all = { id: 'whole-review-reject', round: 1, changes: [note.id], action: 'reject' };
    const rejected = await proxy('decide', all);
    assert.equal(rejected.statusCode, 200, rejected.body);
    assert.deepEqual(rejected.json().noteReturns.map(({ key, annotation, moved }: any) => [key, annotation.comment, moved]),
      [['run:0', 'original', true], ['run:1', 'shared', false]]);
    const restored = store.annotations('paper').filter(note => !note.taskId);
    assert.deepEqual(restored.map(note => note.comment).sort(), ['original', 'shared']);
    store.deleteAnnotation('paper', restored.find(note => note.comment === 'original')!.id);
    const replay = await proxy('decide', all);
    assert.equal(replay.statusCode, 200, replay.body);
    assert.deepEqual(replay.json().noteReturns.map(({ key, returned }: any) => [key, returned]), [['run:0', false], ['run:1', true]]);
    const undoAll = await proxy('undo', { id: all.id });
    assert.equal(undoAll.statusCode, 200, undoAll.body);
    assert.deepEqual(undoAll.json().noteReturns.map(({ key, moved }: any) => [key, moved]), [['run:0', false]]);
    assert.equal((await proxy('undo', { id: all.id })).statusCode, 200, 'Undo can recover its receipt after losing its response');
    const previouslyHidden = restored.find(note => note.comment === 'original')!;
    const manualRestore = await local.inject({ method: 'POST', url: '/api/projects/paper/annotations/' + previouslyHidden.id + '/restore', headers, payload: {} });
    assert.equal(manualRestore.statusCode, 200, manualRestore.body);
    assert.equal((await proxy('undo', { id: all.id })).json().noteReturns, undefined, 'A delayed duplicate must not retract a manually restored copy');
    assert.equal(store.annotation('paper', previouslyHidden.id).deletedAt, undefined);
    store.deleteAnnotation('paper', previouslyHidden.id);
    assert.equal(store.annotation('paper', manuallyReturned.id).createdAt, manuallyReturned.createdAt);
    assert.equal(store.annotation('paper', manuallyReturned.id).deletedAt, undefined, 'Undo leaves a manual return in the manuscript');
    assert.equal((await proxy('undo', { id: 'earlier' })).statusCode, 200);
    const unrelated = await proxy('decide', { ...all, id: 'unrelated', changes: [earlier.id] });
    assert.equal(unrelated.statusCode, 200, unrelated.body);
    assert.equal(unrelated.json().noteReturns, undefined);
    assert.deepEqual(store.annotations('paper').filter(note => !note.taskId).map(note => note.comment), ['shared']);
  } finally { releaseBuild(); await local.close(); workspace.close(); store.close(); await server.close(); await f.close(); }
});
test('rejecting a note restores its source even when previewing an alternative; neighboring edits and undo survive', async () => {
  const f = new Fixture(), engine = f.app(); await engine.ready;
  const task = engine.tasks.create('reject-note', 'Reject a note', [], ['paper'], true);
  f.edit(task, METHOD, 'Method sentence 2.', 'Approach sentence two.');
  f.edit(task, METHOD, 'Detail sentence 15.', 'Detail proposal 15.');
  const round = fakeRound(engine, task.name);
  const word = round.units.find(unit => unit.new_text === 'Approach')!, neighbor = round.units.find(unit => unit.new_text === 'two')!, accepted = round.units.find(unit => unit.new_text === 'proposal')!;
  await engine.review.decide(task.name, { id: 'accept-neighbor', round: 1, changes: [accepted.id], action: 'accept' });
  const server = createServer(engine); await server.listen({ host: '127.0.0.1', port: 0 });
  const address = server.server.address() as { port: number };
  const transport = new Client(`http://127.0.0.1:${address.port}`, engine.csrf);
  engine.url = transport.url;
  const detail = { ...round, units: round.units.map(unit => {
    const lines = engine.repo.blob(round.before, unit.file)!.toString().split('\n');
    const start = lines.slice(0, unit.old_start - 1).map(line => line + '\n').join('').length;
    return { ...unit, old_context: { text: lines[unit.old_start - 1], start } };
  }), sections: [], loose: round.units.map(unit => ({ kind: 'change', units: [unit.id] })) };
  const previews: unknown[] = [];
  let previewFailure: Error | null = null, failOnce = false, connections = 0;
  let renderJob = 'initial', rendering: 'pending' | undefined;
  const client = { url: transport.url, token: transport.token, get: async <T>(route: string) => {
    if (route.includes('/rounds/')) return { ...detail, round: 1, renderJob, rendering, loose: detail.loose.map(block => ({ ...block, after: [{ file: (rendering ? 'initial' : renderJob) + '.png' }] })) } as T;
    if (route.includes('/state?')) return { ...await transport.get<object>(route), renderJob } as T;
    return transport.get<T>(route);
  }, post: async <T>(route: string, body?: unknown) => {
    if (route.endsWith('/source/options/preview')) {
      previews.push(body);
      if (previewFailure) { const error = previewFailure; if (failOnce) previewFailure = null; throw error; }
      return { ...detail, round: 1, after: 'respects-rejection' } as T;
    }
    return transport.post<T>(route, body);
  } };
  const store = new Store(':memory:');
  const workspace = new Workspace(store, new Agent() as unknown as Codex, async () => client);
  store.saveProject({ id: 'paper', name: 'Paper', path: f.root, createdAt: 1 });
  store.saveTask({ id: 'task', projectId: 'paper', name: task.name, title: task.title, worktree: task.worktree, instructions: '', status: 'reviewing', createdAt: 1, updatedAt: 1, feedbackCursor: 0, review: { round: 1 }, error: null } as Task);
  store.saveRun({ id: 'run', taskId: 'task', requestKey: 'run', prompt: '', status: 'completed', createdAt: 1, finishedAt: 2, reviewRound: 1 });
  store.saveItem({ id: 'run', taskId: 'task', type: 'user', text: '', createdAt: 1, meta: { notes: [{ where: `${METHOD} line ${word.old_start}`, quote: 'Method', comment: 'Improve wording.' }] } });
  store.savePreference(noteOptionsKey('task', 'run:0', 1), { key: 'run:0', round: 1, options: [
    { id: 'current', label: 'Main', edits: [{ unit: word.id, text: word.new_text }] },
    { id: 'alternative', label: 'Alternative', reason: 'Another wording.', edits: [{ unit: word.id, text: 'Procedure' }] },
  ] });
  const local = await buildApp({ listener: { kind: 'local', port: 7274, publicOrigin: '', owner: '' }, store, workspace, manuscripts: new Manuscripts(), csrf: 'test-csrf', serialGit: gitQueue(), dist: null, version: 'test', connectReview: async () => { connections++; return client; } });
  const headers = { host: '127.0.0.1:7274', origin: 'http://127.0.0.1:7274', 'x-papilot-token': 'test-csrf' };
  try {
    const options = async () => (await local.inject({ method: 'GET', url: '/api/tasks/task/note-options?key=run:0', headers })).json();
    const earlier = (await options()).comparisonKey;
    renderJob = 'regenerated-figure';
    rendering = 'pending';
    const pendingKey = (await options()).comparisonKey;
    rendering = undefined;
    const initialKey = (await options()).comparisonKey;
    assert.notEqual(initialKey, pendingKey, 'pending strips do not survive completion of the same render job');
    assert.notEqual(initialKey, earlier, 'republishing the same round invalidates cached previews');
    const url = '/api/tasks/task/note-options/preview?key=run:0&round=1&option=current&comparison=';
    const refreshed = await local.inject({ method: 'GET', url: url + initialKey, headers });
    assert.equal(refreshed.statusCode, 200, refreshed.body);
    assert.equal(refreshed.json().loose[0].after[0].file, 'regenerated-figure.png');
    await engine.review.decide(task.name, { id: 'reject-other', round: 1, changes: [neighbor.id], action: 'reject' });
    const rejectedKey = (await options()).comparisonKey;
    assert.notEqual(rejectedKey, initialKey, 'Another note’s rejection invalidates this note’s previews');
    assert.equal((await local.inject({ method: 'GET', url: url + initialKey, headers })).statusCode, 400, 'Stale background requests cannot poison a previous cache entry');
    const currentPreview = await local.inject({ method: 'GET', url: url + rejectedKey, headers });
    assert.equal(currentPreview.statusCode, 200, currentPreview.body);
    assert.equal(currentPreview.json().after, 'respects-rejection', 'Current proposal also uses a decision-aware preview');
    assert.equal(previews.length, 1);
    assert.deepEqual((previews[0] as { rejected: string[] }).rejected, [neighbor.id], 'The engine must validate the same rejection state as the browser comparison key');
    assert.equal((previews[0] as { background: boolean }).background, false);
    assert.equal((await local.inject({ method: 'GET', url: url + rejectedKey + '&background=1', headers })).statusCode, 200);
    assert.equal((previews.at(-1) as { background: boolean }).background, true, 'Prefetch priority reaches the engine');
    for (const [message, transient, expectedStatus] of [['fetch failed', true, 200], ['fetch failed', false, 400], ['Invalid optional LaTeX', false, 400]] as const) {
      previewFailure = new Error(message); failOnce = transient;
      const beforeConnections: number = connections, beforePreviews: number = previews.length;
      const response = await local.inject({ method: 'GET', url: url + rejectedKey, headers });
      assert.equal(response.statusCode, expectedStatus, response.body);
      const attempts = message === 'fetch failed' ? 2 : 1;
      assert.equal(connections - beforeConnections, attempts, 'Only connection failures reconnect, at most once');
      assert.equal(previews.length - beforePreviews, attempts);
      assert.equal(engine.review.decisions(task.name, round)[word.id], 'pending', 'Preview recovery never saves a decision');
      if (expectedStatus === 200) assert.equal(response.json().after, 'respects-rejection');
    }
    previewFailure = null;
    await engine.review.undo(task.name, 'reject-other');
    assert.equal((await options()).comparisonKey, initialKey, 'Undo restores the reusable preview identity');
    for (const option of ['current', 'alternative']) {
      const request = { method: 'POST' as const, url: '/api/tasks/task/note-options', headers, payload: { key: 'run:0', round: 1, option, reject: true, id: 'reject-' + option } };
      const response = await local.inject(request);
      assert.equal(response.statusCode, 200, response.body);
      assert.ok(response.json().locked);
      const replay = await local.inject(request);
      assert.equal(replay.statusCode, 200, 'A lost successful response can be retried with the same action ID: ' + replay.body);
      assert.equal(engine.store.all('SELECT id FROM actions WHERE id=?', request.payload.id).length, 1);
      const changed = await local.inject({ ...request, payload: { ...request.payload, reject: false, accept: true } });
      assert.equal(changed.statusCode, 400, 'The action ID cannot authorize a different decision');
      const duplicate = await local.inject({ ...request, payload: { ...request.payload, id: request.payload.id + '-new' } });
      assert.equal(duplicate.statusCode, 400, 'A new ID cannot re-decide reviewed source');
      assert.match(f.read(METHOD, task.worktree), /Method sentence two\./, 'Only the note’s wording is restored');
      assert.match(f.read(METHOD, task.worktree), /Detail proposal 15\./, 'The accepted neighbor stays accepted');
      const decisions = engine.review.decisions(task.name, round);
      assert.equal(decisions[word.id], 'rejected');
      assert.equal(decisions[neighbor.id], 'pending');
      assert.equal(decisions[accepted.id], 'accepted');
      assert.equal(engine.store.all('SELECT id FROM jobs').length, 0, 'Rejecting never compiles or applies a preview');
      assert.equal(engine.review.latestRound(task.name)?.number, 1);
      assert.equal(store.items('task').length, 1, 'No rejection feedback draft or chat message is created');
      await transport.post(`/api/tasks/${task.name}/undo`, { id: 'reject-' + option });
      assert.match(f.read(METHOD, task.worktree), /Approach sentence two\./);
      assert.equal(engine.review.decisions(task.name, round)[word.id], 'pending');
      const undone = await local.inject(request);
      assert.equal(undone.statusCode, 400, 'A late retry must not repeat an undone decision');
      assert.equal(engine.review.decisions(task.name, round)[word.id], 'pending');
    }
  } finally { await local.close(); workspace.close(); store.close(); await server.close(); await f.close(); }
});
