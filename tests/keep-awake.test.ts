import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import {
  createCallbackKeepAwakeBackend,
  createOsKeepAwakeBackend,
  KeepAwakeController,
  RELEASE_GRACE_MS,
  type KeepAwakeSpawn,
} from '../src/server/keep-awake.ts';
import { attachBackendKeepAwake, desktopKeepAwake, type ElectronPowerSaveBlocker } from '../desktop/keep-awake.ts';
import fs from 'node:fs';
import path from 'node:path';
import { Store } from '../src/server/store.ts';
import { Workspace } from '../src/server/workspace.ts';
import type { AgentRuntime } from '../src/server/agents.ts';

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  unrefCalls = 0;
  killedSignals: Array<NodeJS.Signals | number | undefined> = [];
  stdinEnded = false;
  stdin = Object.assign(new EventEmitter(), {
    end: () => {
      this.stdinEnded = true;
    },
  }) as any;

  unref() {
    this.unrefCalls += 1;
    return this;
  }

  kill(signal?: NodeJS.Signals | number) {
    this.killedSignals.push(signal);
    this.signalCode = typeof signal === 'string' ? signal : 'SIGTERM';
    return true;
  }
}

test('KeepAwakeController acquires on computing, bridges rapid idle->computing within 60s grace, and releases after 60s', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  assert.equal(RELEASE_GRACE_MS, 60_000);

  let acquires = 0;
  let releases = 0;
  const controller = new KeepAwakeController({
    backend: createCallbackKeepAwakeBackend(active => {
      if (active) acquires += 1;
      else releases += 1;
    }),
  });

  // Initially idle: nothing acquired.
  controller.update({ computing: false, waitingForUser: false });
  assert.equal(controller.active, false);
  assert.equal(acquires, 0);

  // Acquires once when computing starts.
  controller.update({ computing: true, waitingForUser: false });
  assert.equal(controller.active, true);
  assert.equal(acquires, 1);
  assert.equal(releases, 0);

  // Repeated computing updates do not flap or double-acquire.
  controller.update({ computing: true, waitingForUser: true });
  assert.equal(acquires, 1);

  // Transition to idle starts 60s grace timer without releasing yet.
  controller.update({ computing: false, waitingForUser: false });
  assert.equal(controller.active, true);
  assert.equal(controller.pendingRelease, true);
  assert.equal(releases, 0);

  // Resuming computing within 59s cancels grace timer and bridges seamlessly.
  t.mock.timers.tick(59_000);
  assert.equal(controller.active, true);
  assert.equal(releases, 0);

  controller.update({ computing: true, waitingForUser: false });
  assert.equal(controller.active, true);
  assert.equal(controller.pendingRelease, false);
  assert.equal(acquires, 1);
  assert.equal(releases, 0);

  // Even past the original 60s mark, staying computing keeps the inhibitor held.
  t.mock.timers.tick(5_000);
  assert.equal(controller.active, true);
  assert.equal(releases, 0);

  // Going idle for the full 60s grace releases the inhibitor.
  controller.update({ computing: false, waitingForUser: false });
  t.mock.timers.tick(59_999);
  assert.equal(controller.active, true);
  assert.equal(releases, 0);

  t.mock.timers.tick(1);
  assert.equal(controller.active, false);
  assert.equal(controller.pendingRelease, false);
  assert.equal(releases, 1);

  // Subsequent computing cycle acquires cleanly again.
  controller.update({ computing: true, waitingForUser: false });
  assert.equal(controller.active, true);
  assert.equal(acquires, 2);

  controller.close();
  assert.equal(controller.active, false);
  assert.equal(releases, 2);
});

test('KeepAwakeController releases sleep inhibition when only waitingForUser and never acquires for waitingForUser alone', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const toggles: boolean[] = [];
  const controller = new KeepAwakeController({
    backend: createCallbackKeepAwakeBackend(active => toggles.push(active)),
  });

  // Waiting for user input alone must NEVER keep a laptop awake.
  controller.update({ computing: false, waitingForUser: true });
  assert.equal(controller.active, false);
  assert.deepEqual(toggles, []);

  // Active turn computes, then pauses waiting for user approval.
  controller.update({ computing: true, waitingForUser: false });
  assert.equal(controller.active, true);
  assert.deepEqual(toggles, [true]);

  controller.update({ computing: false, waitingForUser: true });
  assert.equal(controller.pendingRelease, true);
  t.mock.timers.tick(RELEASE_GRACE_MS);
  assert.equal(controller.active, false);
  assert.deepEqual(toggles, [true, false]);

  controller.close();
});

test('KeepAwakeController releases immediately on close and ignores subsequent updates', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const toggles: boolean[] = [];
  const controller = new KeepAwakeController({
    backend: createCallbackKeepAwakeBackend(active => toggles.push(active)),
  });

  controller.update({ computing: true });
  controller.update({ computing: false });
  assert.equal(controller.active, true);
  assert.equal(controller.pendingRelease, true);

  // Close releases immediately without waiting for the 60s grace timer.
  controller.close();
  assert.equal(controller.active, false);
  assert.equal(controller.pendingRelease, false);
  assert.deepEqual(toggles, [true, false]);

  // Advancing timers and sending new updates after close are no-ops.
  t.mock.timers.tick(RELEASE_GRACE_MS * 2);
  controller.update({ computing: true });
  controller.close();
  assert.equal(controller.active, false);
  assert.deepEqual(toggles, [true, false]);
});

test('createOsKeepAwakeBackend spawns caffeinate -i -w <pid> on macOS and cleans up cleanly', () => {
  const spawns: Array<{ command: string; args: readonly string[]; stdio: unknown }> = [];
  const children: FakeChild[] = [];
  const spawnMock: KeepAwakeSpawn = (command, args, options) => {
    spawns.push({ command, args, stdio: options.stdio });
    const child = new FakeChild();
    children.push(child);
    return child;
  };

  const backend = createOsKeepAwakeBackend({
    platform: 'darwin',
    pid: 4242,
    hasCommand: cmd => cmd === 'caffeinate',
    spawn: spawnMock,
  });

  const handle = backend.acquire();
  assert.ok(handle);
  assert.deepEqual(spawns, [{ command: 'caffeinate', args: ['-i', '-w', '4242'], stdio: 'ignore' }]);
  assert.equal(children[0]!.unrefCalls, 1);

  // Emitting an error event on the child must not crash the process.
  assert.doesNotThrow(() => children[0]!.emit('error', new Error('ENOENT')));

  // Releasing terminates the child idempotently.
  handle.release();
  handle.release();
  assert.deepEqual(children[0]!.killedSignals, ['SIGTERM']);
});

test('createOsKeepAwakeBackend spawns systemd-inhibit on Linux only when present and closes stdin cleanly', () => {
  const spawns: Array<{ command: string; args: readonly string[]; stdio: unknown }> = [];
  const children: FakeChild[] = [];
  const spawnMock: KeepAwakeSpawn = (command, args, options) => {
    spawns.push({ command, args, stdio: options.stdio });
    const child = new FakeChild();
    children.push(child);
    return child;
  };

  // Missing binary returns null without throwing.
  const missingBackend = createOsKeepAwakeBackend({
    platform: 'linux',
    hasCommand: () => false,
    spawn: spawnMock,
  });
  assert.equal(missingBackend.acquire(), null);
  assert.equal(spawns.length, 0);

  // Present binary spawns systemd-inhibit with cat and tears down stdin + SIGTERM.
  const presentBackend = createOsKeepAwakeBackend({
    platform: 'linux',
    hasCommand: cmd => cmd === 'systemd-inhibit',
    spawn: spawnMock,
  });
  const handle = presentBackend.acquire();
  assert.ok(handle);
  assert.deepEqual(spawns, [{
    command: 'systemd-inhibit',
    args: ['--what=idle:sleep', '--who=Papilot', '--why=Active task or build', '--mode=block', 'cat'],
    stdio: ['pipe', 'ignore', 'ignore'],
  }]);
  assert.equal(children[0]!.unrefCalls, 1);
  assert.doesNotThrow(() => children[0]!.stdin.emit('error', new Error('EPIPE')));

  handle.release();
  handle.release();
  assert.equal(children[0]!.stdinEnded, true);
  assert.deepEqual(children[0]!.killedSignals, ['SIGTERM']);
});

test('createOsKeepAwakeBackend handles missing binaries, throwing spawners, and win32 gracefully', () => {
  const throwingSpawn: KeepAwakeSpawn = () => {
    throw new Error('spawn ENOENT');
  };

  const macMissing = createOsKeepAwakeBackend({
    platform: 'darwin',
    hasCommand: () => false,
    spawn: throwingSpawn,
  });
  assert.equal(macMissing.acquire(), null);

  const macThrow = createOsKeepAwakeBackend({
    platform: 'darwin',
    hasCommand: () => true,
    spawn: throwingSpawn,
  });
  assert.equal(macThrow.acquire(), null);

  const linuxThrow = createOsKeepAwakeBackend({
    platform: 'linux',
    hasCommand: () => true,
    spawn: throwingSpawn,
  });
  assert.equal(linuxThrow.acquire(), null);

  const win32 = createOsKeepAwakeBackend({
    platform: 'win32',
    hasCommand: () => true,
    spawn: throwingSpawn,
  });
  assert.equal(win32.acquire(), null);
});

test('desktopKeepAwake manages Electron powerSaveBlocker idempotently with prevent-app-suspension', () => {
  let nextId = 10;
  const started = new Set<number>();
  const startCalls: string[] = [];
  const stopCalls: number[] = [];
  const blocker: ElectronPowerSaveBlocker = {
    start(type) {
      startCalls.push(type);
      const id = nextId++;
      started.add(id);
      return id;
    },
    stop(id) {
      stopCalls.push(id);
      started.delete(id);
    },
    isStarted(id) {
      return started.has(id);
    },
  };

  const desktop = desktopKeepAwake(blocker);
  assert.equal(desktop.active, false);

  desktop.setActive(true);
  desktop.setActive(true);
  assert.equal(desktop.active, true);
  assert.deepEqual(startCalls, ['prevent-app-suspension']);
  assert.deepEqual(stopCalls, []);

  desktop.setActive(false);
  desktop.setActive(false);
  assert.equal(desktop.active, false);
  assert.deepEqual(stopCalls, [10]);

  desktop.setActive(true);
  assert.equal(desktop.active, true);
  desktop.close();
  assert.equal(desktop.active, false);
  assert.deepEqual(stopCalls, [10, 11]);
});

test('attachBackendKeepAwake captures initial busy signal before ready and honors ready keepAwake handshake', () => {
  let nextId = 1;
  const started = new Set<number>();
  const blocker: ElectronPowerSaveBlocker = {
    start() { const id = nextId++; started.add(id); return id; },
    stop(id) { started.delete(id); },
    isStarted(id) { return started.has(id); },
  };
  const desktop = desktopKeepAwake(blocker);
  const child = new EventEmitter();
  let current = true;

  const detach = attachBackendKeepAwake(child, desktop, () => current);

  // Busy signal arrives BEFORE papilot:ready -> immediately acquired!
  child.emit('message', { type: 'papilot:keep-awake', active: true });
  assert.equal(desktop.active, true);

  // Delayed/stale ready handshake (e.g. after async WSL reachability check) must not overwrite an explicit keep-awake update.
  child.emit('message', { type: 'papilot:ready', url: 'http://127.0.0.1:4123', keepAwake: false });
  assert.equal(desktop.active, true);

  // Explicit keep-awake: false releases it cleanly.
  child.emit('message', { type: 'papilot:keep-awake', active: false });
  assert.equal(desktop.active, false);

  // On a fresh backend where no explicit keep-awake arrived yet, ready handshake carrying initial keepAwake: true activates blocker.
  detach();
  const child2 = new EventEmitter();
  const detach2 = attachBackendKeepAwake(child2, desktop, () => current);
  child2.emit('message', { type: 'papilot:ready', url: 'http://127.0.0.1:4123', keepAwake: true });
  assert.equal(desktop.active, true);

  // Messages from a superseded backend are ignored.
  current = false;
  child2.emit('message', { type: 'papilot:keep-awake', active: false });
  assert.equal(desktop.active, true);

  detach2();
  desktop.close();
  assert.equal(desktop.active, false);
});

test('WSL runtime bridge enables desktop keep-awake env and forwards keep-awake signals', () => {
  const wslRuntime = fs.readFileSync(path.resolve('desktop/wsl-runtime.mjs'), 'utf8');
  assert.match(wslRuntime, /env\.PAPILOT_DESKTOP_KEEP_AWAKE\s*=\s*'1'/);
  assert.match(wslRuntime, /message\?\.type === 'papilot:keep-awake'/);
  assert.match(wslRuntime, /send\(\{ type: 'papilot:ready', url, instance, keepAwake: latestKeepAwake \}\)/);
});

test('Workspace.attachKeepAwake drives inhibitor from busyStatus().computing and releases for waiting_input and close', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const store = new Store(':memory:');
  const fakeAgent = Object.assign(new EventEmitter(), {
    start: async () => {},
    request: async () => ({}),
    respond: () => {},
    close: async () => {},
  }) as unknown as AgentRuntime;
  const workspace = new Workspace(store, fakeAgent, async () => ({ url: 'http://unused', token: '', get: async () => ({}), post: async () => ({}) }) as any);

  const toggles: boolean[] = [];
  const controller = new KeepAwakeController({
    backend: createCallbackKeepAwakeBackend(active => toggles.push(active)),
  });
  workspace.attachKeepAwake(controller);

  try {
    const project = { id: 'proj-keep-awake', name: 'Test', path: '/tmp/papilot-keep-awake-test', createdAt: Date.now() };
    store.saveProject(project);
    const task = store.saveTask({
      id: 'task-keep-awake',
      projectId: project.id,
      name: 'task-keep-awake',
      title: 'Compile check',
      instructions: 'Run build',
      worktree: '/tmp/papilot-keep-awake-test',
      threadId: null,
      turnId: null,
      model: null,
      effort: null,
      status: 'queued',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      feedbackCursor: 0,
      error: null,
      review: null,
    });

    // Newly queued/running task triggers computing -> acquires keep-awake.
    store.updateTask(task.id, { status: 'running' });
    assert.equal(workspace.busyStatus().computing, true);
    assert.equal(controller.active, true);
    assert.deepEqual(toggles, [true]);

    // Transitioning to waiting_input (waitingForUser=true, computing=false) starts 60s grace and releases.
    store.updateTask(task.id, { status: 'waiting_input' });
    assert.deepEqual(workspace.busyStatus(), { computing: false, waitingForUser: true });
    assert.equal(controller.active, true);
    assert.equal(controller.pendingRelease, true);

    t.mock.timers.tick(RELEASE_GRACE_MS);
    assert.equal(controller.active, false);
    assert.deepEqual(toggles, [true, false]);

    // Re-entering building re-acquires; workspace.close() releases immediately.
    store.updateTask(task.id, { status: 'building' });
    assert.equal(controller.active, true);
    assert.deepEqual(toggles, [true, false, true]);

    await workspace.close();
    assert.equal(controller.active, false);
    assert.deepEqual(toggles, [true, false, true, false]);
  } finally {
    store.close();
  }
});
