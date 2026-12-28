import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createPendingTaskSlot, desktopNotifications, type DesktopAlert } from '../desktop/notifications.ts';
import { createTaskNavigation, resolvePendingOpenTask, startupTaskSelection } from '../src/web/pending-open-task.ts';

const alert: DesktopAlert = { taskId: 'task-1', title: 'Review ready', body: 'Revise the abstract', sound: true };
class FakeNotification extends EventEmitter {
  closed = 0;
  outcome: 'show' | 'failed' | 'throw' | 'pending' = 'show';
  show() { if (this.outcome === 'throw') throw new Error('Unavailable'); if (this.outcome !== 'pending') this.emit(this.outcome); }
  close() { this.closed++; this.emit('close'); }
}
function fixture() {
  const created: { options: { title: string; body: string; silent: boolean }; notification: FakeNotification }[] = [];
  const opened: (string | null)[] = [];
  let supported = true;
  let outcome: FakeNotification['outcome'] = 'show';
  const service = desktopNotifications({ supported: () => supported, open: id => { opened.push(id); }, create: options => {
    const notification = new FakeNotification(); notification.outcome = outcome;
    created.push({ options, notification }); return notification;
  } });
  return { service, created, opened, unsupported: () => { supported = false; }, outcome: (value: typeof outcome) => { outcome = value; } };
}

test('native notifications carry sound preferences and activate their task', async () => {
  const { service, created, opened } = fixture();
  assert.equal(await service.show(alert), true);
  assert.deepEqual(created[0].options, { title: alert.title, body: alert.body, silent: false });
  created[0].notification.emit('click');
  assert.deepEqual(opened, ['task-1']);
  assert.equal(created[0].notification.closed, 1);
  assert.equal(await service.show({ ...alert, sound: false, taskId: null }), true);
  assert.equal(created[1].options.silent, true);
  created[1].notification.emit('click');
  assert.deepEqual(opened, ['task-1', null]);
  service.close();
});

test('replacing an alert survives a delayed close from the old notification', async () => {
  const { service, created } = fixture();
  await service.show(alert);
  await service.show(alert);
  assert.equal(created[0].notification.closed, 1);
  created[0].notification.emit('close');
  await service.show(alert);
  assert.equal(created[1].notification.closed, 1);
  service.close();
  assert.equal(created[2].notification.closed, 1);
});

test('unsupported systems, invalid IPC and OS failures report failure', async () => {
  const f = fixture();
  for (const invalid of [null, {}, { ...alert, sound: 'yes' }, { ...alert, taskId: '' }, { ...alert, title: ' ' }, { ...alert, title: 'a'.repeat(257) }, { ...alert, body: 'a'.repeat(2001) }]) {
    assert.equal(await f.service.show(invalid), false);
  }
  assert.equal(f.created.length, 0);
  f.outcome('failed'); assert.equal(await f.service.show(alert), false);
  f.outcome('throw'); assert.equal(await f.service.show(alert), false);
  f.unsupported(); assert.equal(await f.service.show(alert), false);
  assert.equal(f.created.length, 2);
  f.service.close();
});

test('an unresponsive OS times out and closes its pending notification', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(); f.outcome('pending');
  const sent = f.service.show(alert);
  t.mock.timers.tick(10000);
  assert.equal(await sent, false);
  assert.equal(f.created[0].notification.closed, 1);
});

test('pending sends settle on shutdown and retained notifications are bounded', async () => {
  const f = fixture(); f.outcome('pending');
  const sent = f.service.show(alert); f.service.close();
  assert.equal(await sent, false);
  f.outcome('show');
  for (let i = 0; i < 51; i++) await f.service.show({ ...alert, taskId: String(i) });
  assert.equal(f.created[1].notification.closed, 1);
  f.service.close();
  assert.ok(f.created.every(item => item.notification.closed === 1));
});

test('cold-window pending open-task slot preserves latest notification click until consumed once', () => {
  const slot = createPendingTaskSlot();
  assert.equal(slot.peek(), null);
  assert.equal(slot.take(), null);

  // Invalid / empty IDs are ignored.
  slot.set(null);
  slot.set('');
  slot.set('x'.repeat(201));
  assert.equal(slot.peek(), null);

  // Clicking a notification before the renderer mounts stores the task ID.
  slot.set('task-cold-1');
  assert.equal(slot.peek(), 'task-cold-1');
  // Rapid second click replaces with the latest clicked task.
  slot.set('task-cold-2');
  assert.equal(slot.take(), 'task-cold-2');
  // Consuming clears the slot so later reloads never re-open stale tasks.
  assert.equal(slot.take(), null);
  assert.equal(slot.peek(), null);
});

test('resolvePendingOpenTask waits until snapshot loads, opens matching tasks with project, and drops missing/deleting tasks', () => {
  // Snapshot not loaded yet -> wait (do not drop!).
  assert.deepEqual(resolvePendingOpenTask('task-42', null), { status: 'wait' });
  assert.deepEqual(resolvePendingOpenTask('task-42', undefined), { status: 'wait' });

  const tasks = [
    { id: 'task-1', projectId: 'paper-a', status: 'done' },
    { id: 'task-42', projectId: 'paper-b', status: 'waiting_input' },
    { id: 'task-deleting', projectId: 'paper-a', status: 'deleting' },
  ];

  // Snapshot loaded and task exists -> open with its projectId.
  assert.deepEqual(resolvePendingOpenTask('task-42', tasks), {
    status: 'open',
    taskId: 'task-42',
    projectId: 'paper-b',
  });

  // Snapshot loaded and task is deleting or genuinely absent -> drop cleanly.
  assert.deepEqual(resolvePendingOpenTask('task-deleting', tasks), { status: 'drop' });
  assert.deepEqual(resolvePendingOpenTask('task-missing', tasks), { status: 'drop' });
  assert.deepEqual(resolvePendingOpenTask(null, tasks), { status: 'drop' });
});

test('switching manuscripts during startup cancels a delayed notification even with no selected task', async () => {
  const tasks = [{ id: 'task-cold', projectId: 'paper', status: 'done', archivedAt: 1 }];
  let project = 'paper', selected = startupTaskSelection(tasks, '') ?? '';
  let pending: string | null = null;
  const nav = createTaskNavigation(id => { selected = id; }, id => { project = id; }, id => { pending = id; });
  let release!: (id: string) => void;
  const startup = nav.takeOpenTask(() => new Promise(resolve => { release = resolve; }));
  nav.switchProject('second');
  release('task-cold');
  await startup;
  assert.deepEqual([project, selected, pending], ['second', '', null]);

  // A fresh notification is still accepted, and a manual page switch clears it.
  await nav.takeOpenTask(async () => 'task-cold');
  assert.equal(pending, 'task-cold');
  nav.setSelected('');
  assert.equal(pending, null);
});

test('startup marks only a real change to an unarchived task as automatic', () => {
  const archived = { id: 'archived', archivedAt: 1 };
  assert.equal(startupTaskSelection([], ''), null);
  assert.equal(startupTaskSelection([archived], ''), null);
  assert.equal(startupTaskSelection([{ id: 'first' }, { id: 'last' }, archived], ''), 'last');
  assert.equal(startupTaskSelection([{ id: 'first' }], 'first'), null);
});
