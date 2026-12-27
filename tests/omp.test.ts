import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionAcpAgent } from '../src/server/codebuddy.ts';
import { OMP_HELPER_PROFILE, OmpAgent } from '../src/server/omp.ts';

// The parts of `omp acp` Papilot relies on, as omp 19.8.15 answers them: both
// session modes and config options, a model option only once a provider is
// signed in, and failures reported as "Internal error" with the reason in data.
function fixture({ signedIn = true, failure = '' } = {}) {
  const launches: { binary: string; args: string[]; cwd: string; calls: any[]; killed: boolean }[] = [];
  let resumeFails = false;
  const options = (mode: string, model: string) => [
    { id: 'mode', category: 'mode', type: 'select', currentValue: mode, options: [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }] },
    ...(signedIn ? [{ id: 'model', category: 'model', type: 'select', currentValue: model, options: [{ value: 'anthropic/claude-sonnet-5', name: 'Claude Sonnet 5' }, { value: 'openai/gpt-6', name: 'GPT-6' }] }] : []),
    { id: 'thinking', category: 'thought_level', type: 'select', currentValue: 'auto', options: ['off', 'auto', 'high'].map(value => ({ value, name: value })) },
  ];
  let serial = 0;
  const launch = (binary: string, args: string[], spawn: { cwd: string }) => {
    const calls: any[] = [];
    const entry = { binary, args, cwd: spawn.cwd, calls, killed: false };
    launches.push(entry);
    const child: any = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => { entry.killed = true; setImmediate(() => child.emit('close', 0)); return true; };
    const send = (message: any) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    const state = { mode: 'default', model: 'anthropic/claude-sonnet-5' };
    let buffer = '';
    child.stdin.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const message = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
        calls.push(message);
        setImmediate(() => {
          const { id, method, params } = message;
          const session = () => ({ modes: { currentModeId: state.mode, availableModes: [{ id: 'default', name: 'Default' }, { id: 'plan', name: 'Plan' }] }, configOptions: options(state.mode, state.model) });
          if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { resume: {}, close: {} } }, authMethods: [{ id: 'agent', name: 'Use existing local credentials' }] } });
          else if (failure && method === 'session/new') send({ id, error: { code: -32603, message: 'Internal error', data: { details: failure } } });
          else if (method === 'session/new') send({ id, result: { sessionId: `omp-${++serial}`, ...session() } });
          else if (resumeFails && method === 'session/resume') send({ id, error: { code: -32603, message: 'Internal error', data: { details: 'Session file is locked' } } });
          else if (method === 'session/resume') send({ id, result: session() });
          else if (method === 'session/set_mode') { state.mode = params.modeId; send({ id, result: {} }); }
          else if (method === 'session/set_config_option') { if (params.configId === 'model') state.model = params.value; send({ id, result: { configOptions: options(state.mode, state.model) } }); }
          else if (method === 'session/prompt') {
            send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } } } });
            send({ id, result: { stopReason: 'end_turn' } });
          } else if (id !== undefined) send({ id, result: {} });
        });
      }
    });
    return child;
  };
  const agent = new OmpAgent('fake-omp', launch as any);
  const turn = async (params: any) => {
    const done = new Promise<any>(resolve => {
      const listen = (message: any) => { if (message.method === 'turn/completed') { agent.off('notification', listen); resolve(message.params.turn); } };
      agent.on('notification', listen);
    });
    await agent.request('turn/start', { input: [{ type: 'text', text: 'Edit the paper.' }], ...params });
    return done;
  };
  return { agent, launch, launches, turn, failResume: (value: boolean) => { resumeFails = value; } };
}
const workspace = () => fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-omp-test-'));

test('omp starts each task in a process launched with the approval mode its permissions select', { timeout: 10000 }, async () => {
  const f = fixture(), cwd = workspace();
  try {
    await f.agent.start();
    assert.equal(f.agent.ready, true);
    assert.equal(f.agent.supportsReadOnlyTasks, false);
    assert.deepEqual(f.launches[0].args, ['acp', '--approval-mode', 'write'], 'discovery never borrows a yolo default from the user\'s omp settings');
    assert.equal(f.launches[0].calls.some(call => ['authenticate', 'session/prompt'].includes(call.method)), false);
    assert.deepEqual(f.agent.permissionOptions(), [
      { value: 'supervised', label: 'Supervised', detail: 'Ask before commands and file changes.' },
      { value: 'workspace', label: 'Default', detail: 'Ask before commands' },
      { value: 'full', label: 'YOLO', detail: 'Approve all tools' },
    ]);
    assert.deepEqual((await f.agent.request('model/list')).data, [
      { model: 'anthropic/claude-sonnet-5', displayName: 'Claude Sonnet 5', isDefault: true, supportedReasoningEfforts: ['off', 'auto', 'high'].map(reasoningEffort => ({ reasoningEffort })), defaultReasoningEffort: 'auto' },
      { model: 'openai/gpt-6', displayName: 'GPT-6', isDefault: false, supportedReasoningEfforts: [], defaultReasoningEffort: null },
    ]);
    for (const [permissions, mode] of [['supervised', 'always-ask'], ['workspace', 'write'], ['full', 'yolo'], [undefined, 'write']] as const) {
      const { thread } = await f.agent.request('thread/start', { cwd, ...(permissions ? { taskPermissions: permissions } : {}), model: 'openai/gpt-6' });
      const worker = f.launches.at(-1)!;
      assert.deepEqual(worker.args, ['acp', '--approval-mode', mode]);
      assert.equal(worker.cwd, cwd);
      assert.ok(worker.calls.some(call => call.method === 'session/set_config_option' && call.params.configId === 'model' && call.params.value === 'openai/gpt-6'));
      assert.deepEqual(worker.calls.filter(call => call.method === 'session/set_mode').map(call => call.params.modeId), ['default'], 'a task never runs in omp\'s Plan mode');
      await f.agent.closeThread(thread.id);
    }
    assert.equal(f.launches.length, 5);
  } finally { f.agent.close(); fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('omp relaunches a task whose permissions changed and resumes its session there', { timeout: 10000 }, async () => {
  const f = fixture(), cwd = workspace();
  try {
    await f.agent.start();
    const { thread } = await f.agent.request('thread/start', { cwd, taskPermissions: 'workspace' });
    assert.equal((await f.turn({ threadId: thread.id })).status, 'completed');
    assert.equal(f.launches.length, 2);
    assert.equal((await f.turn({ threadId: thread.id, taskPermissions: 'full' })).status, 'completed');
    assert.equal(f.launches.length, 3);
    assert.deepEqual(f.launches[2].args, ['acp', '--approval-mode', 'yolo']);
    assert.equal(f.launches[2].cwd, cwd);
    assert.deepEqual(f.launches[2].calls.filter(call => call.method === 'session/resume').map(call => call.params.sessionId), [thread.id]);
    assert.deepEqual(f.launches[2].calls.filter(call => call.method === 'session/prompt').map(call => call.params.sessionId), [thread.id], 'the task keeps its omp session');
    // A later turn that names no permissions keeps the task's last choice.
    assert.equal((await f.turn({ threadId: thread.id })).status, 'completed');
    assert.deepEqual(f.launches.at(-1)!.args, ['acp', '--approval-mode', 'yolo']);
    await assert.rejects(f.agent.request('turn/start', { threadId: thread.id, taskPermissions: 'auto', input: [] }), /does not support the selected permissions/);
  } finally { f.agent.close(); fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('omp never prompts a live process launched with other permissions', { timeout: 10000 }, async () => {
  const f = fixture(), cwd = workspace();
  const prompts = (index: number) => f.launches[index].calls.filter(call => call.method === 'session/prompt').length;
  try {
    await f.agent.start();
    // Paused before its first turn, the task still has its yolo process.
    const { thread } = await f.agent.request('thread/start', { cwd, taskPermissions: 'full' });
    assert.deepEqual([f.launches[1].args.at(-1), f.launches[1].killed], ['yolo', false]);
    assert.equal((await f.turn({ threadId: thread.id, taskPermissions: 'workspace' })).status, 'completed');
    assert.deepEqual([f.launches[1].killed, prompts(1)], [true, 0], 'the yolo process ends without a prompt');
    assert.deepEqual([f.launches[2].args.at(-1), prompts(2)], ['write', 1]);

    // Resuming with lower permissions replaces a live process too.
    await f.agent.request('thread/resume', { threadId: thread.id, cwd, taskPermissions: 'full' });
    assert.deepEqual([f.launches.length, f.launches[3].args.at(-1)], [4, 'yolo']);
    await f.agent.request('thread/resume', { threadId: thread.id, cwd, taskPermissions: 'supervised' });
    assert.deepEqual([f.launches[3].killed, f.launches.length, f.launches[4].args.at(-1)], [true, 5, 'always-ask']);
    await f.agent.request('thread/resume', { threadId: thread.id, cwd, taskPermissions: 'supervised' });
    assert.equal(f.launches.length, 5, 'unchanged permissions keep the process');
  } finally { f.agent.close(); fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('omp retries a failed restore with the permissions it was restored with', { timeout: 10000 }, async () => {
  const f = fixture(), cwd = workspace();
  try {
    await f.agent.start();
    const { thread } = await f.agent.request('thread/start', { cwd, taskPermissions: 'full' });
    f.failResume(true);
    await assert.rejects(f.agent.request('thread/resume', { threadId: thread.id, cwd }), /Session file is locked/);
    f.failResume(false);
    assert.equal((await f.turn({ threadId: thread.id })).status, 'completed');
    assert.deepEqual(f.launches.slice(1).map(entry => entry.args.at(-1)), ['yolo', 'write', 'write']);
  } finally { f.agent.close(); fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('omp refuses read-only tasks and unknown permissions before launching a process', { timeout: 10000 }, async () => {
  const f = fixture(), cwd = workspace();
  try {
    await f.agent.start();
    await assert.rejects(f.agent.request('thread/start', { cwd, sandbox: 'read-only' }), /The selected agent does not support read-only tasks through ACP\. Select another agent\./);
    await assert.rejects(f.agent.request('thread/start', { cwd, taskPermissions: 'auto' }), /This agent does not support the selected permissions\./);
    await assert.rejects(f.agent.taskPermissionConfig('plan'), /This agent does not support the selected permissions\./);
    assert.equal(f.launches.length, 1, 'only the discovery process ran');
  } finally { f.agent.close(); fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('omp without a signed-in provider stays unavailable and says how to sign in', { timeout: 10000 }, async () => {
  const f = fixture({ signedIn: false });
  try {
    await assert.rejects(f.agent.start(), /omp is unavailable: omp has no signed-in model provider\. Install omp .*\/login.*PAPILOT_OMP_BIN/);
    assert.equal(f.agent.ready, false);
    assert.equal(f.launches[0].calls.some(call => call.method === 'session/prompt'), false);
    assert.equal(f.launches[0].calls.at(-1).method, 'session/close', 'omp keeps no empty session from a refused start');
    const account = await f.agent.request('account/read', {});
    assert.equal(account.account, null);
    assert.equal(account.requiresOpenaiAuth, true);
  } finally { f.agent.close(); }
});

test('omp failures show the reason omp gives, not the protocol\'s generic error', { timeout: 10000 }, async () => {
  const f = fixture({ failure: 'Model registry is locked by another omp process' });
  try {
    await assert.rejects(f.agent.start(), error => {
      assert.match((error as Error).message, /omp is unavailable: Model registry is locked by another omp process\./);
      assert.doesNotMatch((error as Error).message, /Internal error/);
      return true;
    });
  } finally { f.agent.close(); }
});

test('an omp workflow helper asks before every file change', { timeout: 10000 }, async () => {
  const f = fixture(), cwd = workspace();
  const helper = new SessionAcpAgent(OMP_HELPER_PROFILE, 'fake-omp', f.launch as any);
  try {
    await helper.start();
    assert.deepEqual(helper.permissionOptions().map(option => option.value), ['workspace']);
    await helper.request('thread/start', { cwd, sandbox: 'workspace-write' });
    assert.deepEqual(f.launches.map(entry => entry.args), [['acp', '--approval-mode', 'always-ask'], ['acp', '--approval-mode', 'always-ask']]);
  } finally { helper.close(); f.agent.close(); fs.rmSync(cwd, { recursive: true, force: true }); }
});
