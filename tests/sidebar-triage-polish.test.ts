import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DEFAULT_SHIFT_GUARD_MS,
  SidebarShiftGuard,
  switchArchiveView,
  PendingSidebarMutations,
  detectShiftedBands,
  isOpenMenuTarget,
  isPointerActivatedClick,
  type RowVerticalGeometry,
} from '../src/web/sidebar-shift-guard.ts';
import { lostTaskListFocus, taskMenuKey } from '../src/web/focus.ts';
import { afterArchive, canRestoreUndoFocus, sameNavigation, SidebarUndoNotice, PausableDismissTimer, SIDEBAR_UNDO_DURATION_MS, finishUndoPointer, undoButtonHandlers, type UndoButtonPress } from '../src/web/sidebar-undo-notice.tsx';
import {
  NoteResultsCache,
  PREFETCH_FRESH_MS,
  PREFETCH_HOVER_DELAY_MS,
  PREFETCH_LEAVE_GRACE_MS,
  TaskPrefetcher,
  TimelineCacheStore,
  hasNoteResultItems,
  noteResultsCacheKey,
} from '../src/web/task-prefetch.ts';
import type { NoteResult, TimelineItem } from '../src/shared.ts';

function rowRect(contentTop: number, height = 52): RowVerticalGeometry {
  return { contentTop, height };
}

function makeItem(taskId: string, id: string, text: string, createdAt = 1): TimelineItem {
  return { id, taskId, type: 'assistant', text, createdAt };
}

function makeFakeClock(start = 10_000) {
  let now = start;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let nextId = 1;
  return {
    now: () => now,
    setTimer(fn: () => void, ms: number) {
      const id = nextId++;
      timers.set(id, { at: now + Math.max(0, ms), fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer(handle: ReturnType<typeof setTimeout>) {
      timers.delete(handle as unknown as number);
    },
    advance(ms: number) {
      const target = now + ms;
      while (true) {
        let earliest: [number, { at: number; fn: () => void }] | null = null;
        for (const entry of timers.entries()) {
          if (entry[1].at <= target && (!earliest || entry[1].at < earliest[1].at)) {
            earliest = entry;
          }
        }
        if (!earliest) break;
        timers.delete(earliest[0]);
        now = earliest[1].at;
        earliest[1].fn();
      }
      now = target;
    },
    pendingCount: () => timers.size,
  };
}

test('SidebarShiftGuard activates on background reorder >= half row height, scopes blocked clicks per target, and guards dblclick', () => {
  let now = 1000;
  const guard = new SidebarShiftGuard({ now: () => now, guardMs: DEFAULT_SHIFT_GUARD_MS });
  const viewport = { visibleTop: 0, visibleBottom: 400 };

  const initial = new Map<string, RowVerticalGeometry>([
    ['pinned', rowRect(0, 52)],
    ['a', rowRect(55, 52)],
    ['b', rowRect(110, 52)],
  ]);
  assert.equal(guard.reconcile(initial, viewport), false);
  assert.equal(guard.isActive(), false);

  // Small sub-half-row jitter (20px < 26px) should not activate guard.
  const jitter = new Map<string, RowVerticalGeometry>([
    ['pinned', rowRect(0, 52)],
    ['a', rowRect(75, 52)],
    ['b', rowRect(130, 52)],
  ]);
  assert.equal(guard.reconcile(jitter, viewport), false);
  assert.equal(guard.isActive(), false);

  // Reset to clean positions, then simulate background reorder swapping 'a' and 'b'.
  guard.reset();
  guard.reconcile(initial, viewport);
  const reordered = new Map<string, RowVerticalGeometry>([
    ['pinned', rowRect(0, 52)],
    ['b', rowRect(55, 52)],
    ['a', rowRect(110, 52)],
  ]);
  assert.equal(guard.reconcile(reordered, viewport), true);
  assert.equal(guard.isActive(), true);
  assert.equal(guard.shouldBlockPointer(20, 'pinned'), false, 'unshifted pinned row remains clickable');
  assert.equal(guard.shouldBlockPointer(80, 'b'), true, 'shifted slot 1 is blocked');
  assert.equal(guard.shouldBlockPointer(130, 'a'), true, 'shifted slot 2 is blocked');

  // Record a blocked pointerdown right before expiry; paired click and dblclick on the SAME target/row are caught,
  // while an unrelated click on a stationary row is NOT swallowed.
  const targetB = {} as EventTarget;
  const targetPinned = {} as EventTarget;
  now += 490;
  assert.equal(guard.isActive(), true);
  guard.recordBlockedPointer(targetB, 'b', 80, 1);
  now += 20;
  guard.releaseBlockedPointer(1);
  assert.equal(guard.isActive(), false, 'guard expires after 500ms');
  assert.equal(guard.consumeBlockedPointerClick(targetPinned, 'pinned', 20), false, 'unrelated stationary click must never be swallowed');
  assert.equal(guard.consumeBlockedPointerClick(targetB, 'b', 80), true, 'paired click for blocked pointerdown is suppressed');
  assert.equal(guard.consumeBlockedPointerClick(targetB, 'b', 80), false, 'paired click is consumed once');
  assert.equal(guard.consumeBlockedDoubleClick(targetPinned, 'pinned', 20), false, 'unrelated dblclick is not suppressed');
  assert.equal(guard.consumeBlockedDoubleClick(targetB, 'b', 80), true, 'paired dblclick for blocked pointerdown is suppressed');
});

test('a guarded Pin press stays blocked through release, regardless of the hold duration', () => {
  const clock = makeFakeClock();
  const guard = new SidebarShiftGuard({ now: clock.now });
  const pin = new EventTarget();
  guard.reconcile(new Map([['a', rowRect(0)], ['b', rowRect(55)]]));
  guard.reconcile(new Map([['b', rowRect(0)], ['a', rowRect(55)]]));
  clock.advance(100);
  assert.ok(guard.shouldBlockPointer(20, 'b'));
  guard.recordBlockedPointer(pin, 'b', 20, 1);
  guard.releaseBlockedPointer(2);
  clock.advance(450);
  assert.equal(guard.isActive(), false);
  guard.releaseBlockedPointer(1);
  assert.equal(guard.consumeBlockedPointerClick(pin, 'b', 20, 2), false);
  assert.ok(guard.consumeBlockedPointerClick(pin, 'b', 20, 1));
  assert.ok(guard.consumeBlockedDoubleClick(pin, 'b', 20));
  assert.equal(guard.consumeBlockedPointerClick(pin, 'b', 20, 1), false, 'fresh click works');

  guard.recordBlockedPointer(pin, 'b', 20, 1);
  clock.advance(5000);
  guard.releaseBlockedPointer(1);
  guard.cancelBlockedPointer(1, true); // Implicit lostpointercapture after a touch release.
  assert.ok(guard.consumeBlockedPointerClick(pin, 'b', 40, 1), 'same control after scrolling');
  assert.ok(guard.consumeBlockedDoubleClick(pin, 'b', 40));
});

test('cancellation, a new press or post-release expiry retires a blocked press', () => {
  const clock = makeFakeClock();
  const guard = new SidebarShiftGuard({ now: clock.now });
  const pin = new EventTarget();
  guard.recordBlockedPointer(pin, 'b', 20, 1);
  guard.cancelBlockedPointer(1);
  guard.releaseBlockedPointer(1);
  assert.equal(guard.consumeBlockedPointerClick(pin, 'b', 20, 1), false);
  assert.equal(guard.consumeBlockedDoubleClick(pin, 'b', 20), false);
  guard.recordBlockedPointer(pin, 'b', 20, 1);
  guard.cancelBlockedPointer(1, true); // Lost capture before release cancels this gesture.
  assert.equal(guard.consumeBlockedPointerClick(pin, 'b', 20, 1), false);
  guard.recordBlockedPointer(pin, 'b', 20, 1);
  guard.releaseBlockedPointer(1);
  guard.cancelBlockedPointer(1);
  assert.equal(guard.consumeBlockedPointerClick(pin, 'b', 20, 1), false);
  guard.recordBlockedPointer(pin, 'b', 20, 1);
  guard.releaseBlockedPointer(1);
  clock.advance(500);
  assert.equal(guard.consumeBlockedPointerClick(pin, 'b', 20, 1), false);
});

test('detectShiftedBands guards newly-inserted visible top row and ignores offscreen reorders after scroll', () => {
  const prev = new Map<string, RowVerticalGeometry>([
    ['a', rowRect(0, 52)],
    ['b', rowRect(55, 52)],
  ]);
  const next = new Map<string, RowVerticalGeometry>([
    ['new-top', rowRect(0, 52)],
    ['a', rowRect(55, 52)],
    ['b', rowRect(110, 52)],
  ]);
  const visibleResult = detectShiftedBands(prev, next, { visibleTop: 0, visibleBottom: 300 });
  assert.equal(visibleResult.shiftedRowIds.has('a'), true);
  assert.equal(visibleResult.shiftedRowIds.has('b'), true);
  assert.equal(visibleResult.shiftedRowIds.has('new-top'), true, 'new row occupying previous slot of row a is guarded');

  // After scrolling down 500px, reordering two offscreen rows (0..107) must NOT produce guarded bands
  // or block a stationary visible row at contentTop 550.
  const scrolledPrev = new Map<string, RowVerticalGeometry>([
    ['off-1', rowRect(0, 52)],
    ['off-2', rowRect(55, 52)],
    ['visible-stationary', rowRect(550, 52)],
  ]);
  const scrolledNext = new Map<string, RowVerticalGeometry>([
    ['off-2', rowRect(0, 52)],
    ['off-1', rowRect(55, 52)],
    ['visible-stationary', rowRect(550, 52)],
  ]);
  const offscreenResult = detectShiftedBands(scrolledPrev, scrolledNext, { visibleTop: 500, visibleBottom: 900 });
  assert.deepEqual(offscreenResult.bands, [], 'offscreen reorder must produce zero visible guarded bands');
  assert.equal(offscreenResult.shiftedRowIds.size, 0);

  const guard = new SidebarShiftGuard();
  guard.reconcile(scrolledPrev, { visibleTop: 0, visibleBottom: 400 });
  guard.refreshBaseline(scrolledPrev, { visibleTop: 500, visibleBottom: 900 });
  assert.equal(guard.reconcile(scrolledNext, { visibleTop: 500, visibleBottom: 900 }), false, 'offscreen reorder after scroll must not activate guard');
  assert.equal(guard.shouldBlockPointer(570, 'visible-stationary'), false);
});

function orderedRows(ids: string) {
  return new Map([...ids].map((id, index) => [id, rowRect(index * 55)]));
}

for (const archived of [true, false]) {
  const from = archived ? 'archived' : 'current';
  for (const action of ['immediate', 'Enter', 'Escape']) {
    test(`automatic switch from ${from} guards replacement rows for 500 ms (${action})`, () => {
      const clock = makeFakeClock();
      const guard = new SidebarShiftGuard({ now: clock.now });
      const view = { archived, navigation: 1 };
      guard.refreshBaseline(orderedRows('abc'));
      const next = switchArchiveView(view, !archived, 'refresh');
      assert.equal(next.archived, !archived);
      assert.equal(next.navigation, view.navigation, 'keep the old geometry');
      if (action !== 'immediate') {
        guard.reconcile(orderedRows('bc'));
        clock.advance(1000);
      }
      const change = action === 'Enter' ? { removed: 'c' } : undefined;
      assert.ok(guard.reconcile(orderedRows(action === 'immediate' ? 'axy' : 'xay'), undefined, change));
      clock.advance(499);
      assert.ok(guard.shouldBlockPointer(action === 'immediate' ? 75 : 20, 'x'));
      clock.advance(1);
      assert.equal(guard.shouldBlockPointer(action === 'immediate' ? 75 : 20, 'x'), false);
    });
  }

  test(`explicit navigation from ${from} resets the guard even when blur already switched views`, () => {
    const view = { archived, navigation: 1 };
    assert.equal(switchArchiveView(view, archived, 'navigation'), view);
    assert.deepEqual(switchArchiveView(view, archived, 'explicit'), { archived, navigation: 2 });
    const next = switchArchiveView(view, !archived, 'navigation');
    assert.equal(next.navigation, view.navigation + 1);
    assert.equal(next.archived, !archived);
  });
}

for (const kind of ['archive', 'delete']) {
  test(`background ${kind} at the bottom guards a Pin that moved only because scrollTop was clamped`, () => {
    const guard = new SidebarShiftGuard();
    const rows = orderedRows('abcdefghijklm');
    guard.reconcile(rows, { visibleTop: 0, visibleBottom: 220 });
    guard.refreshBaseline(rows, { visibleTop: 495, visibleBottom: 715 });
    const next = [...rows.keys()].flatMap(id => {
      if (id !== 'm') return [{ id, archived: false }];
      return kind === 'archive' ? [{ id, archived: true }] : [];
    });
    const visible = orderedRows(next.filter(row => !row.archived).map(row => row.id).join(''));
    assert.ok(guard.reconcile(visible, { visibleTop: 440, visibleBottom: 660 }));
    assert.ok(guard.isRowGuarded('l'));
    assert.ok(guard.shouldBlockPointer(440 + 190), 'old pointer position in the new viewport');
    assert.equal(guard.isRowGuarded('a'), false);
  });
}

test('automatic sidebar height changes guard only actual screen displacement', () => {
  const guard = new SidebarShiftGuard();
  const rows = orderedRows('abcdefghijklm');
  guard.refreshBaseline(rows, { screenTop: 180, visibleTop: 491, visibleBottom: 719 });
  // Removing chrome above the list offsets the scroll clamp exactly.
  assert.equal(guard.reconcile(rows, { screenTop: 127, visibleTop: 438, visibleBottom: 719 }), false);
  // Removing chrome below it moves the same rows under the pointer.
  assert.ok(guard.reconcile(rows, { screenTop: 127, visibleTop: 385, visibleBottom: 719 }));
  assert.ok(guard.isRowGuarded('l'));
  assert.equal(guard.isRowGuarded('a'), false);
});

test('manual dismissal exempts only its own scroll clamp and preserves background guards', () => {
  const guard = new SidebarShiftGuard();
  const before = { visibleTop: 495, visibleBottom: 715 };
  const after = { visibleTop: 440, visibleBottom: 715 };
  const rows = orderedRows('abcdefghijklm');
  const swapped = orderedRows('abcdefghijkml');
  guard.refreshBaseline(rows, before);
  assert.equal(guard.reconcile(rows, after, new Set()), false);
  assert.ok(guard.reconcile(swapped, after), 'next reorder still guards');
  assert.ok(guard.isRowGuarded('m'));
  guard.refreshBaseline(swapped, before);
  assert.equal(guard.reconcile(swapped, after, new Set()), false);
  assert.ok(guard.isRowGuarded('m'), 'dismissal leaves an existing guard intact');
  guard.reset();
  guard.refreshBaseline(rows, before);
  assert.ok(guard.reconcile(swapped, after, new Set()), 'simultaneous background reorder still guards');
});

for (const key of ['Enter', 'Escape']) {
  test(`${key} after a deferred pin protects both sides of the swap with the rename target`, () => {
    const clock = makeFakeClock();
    const guard = new SidebarShiftGuard({ now: clock.now });
    guard.refreshBaseline(orderedRows('abc'));
    const change = key === 'Enter' ? { removed: 'a' } : undefined;
    assert.ok(guard.reconcile(orderedRows('bac'), undefined, change));
    clock.advance(100);
    assert.ok(guard.shouldBlockPointer(75, 'a'));
    assert.ok(guard.shouldBlockPointer(20, 'b'));
    assert.equal(guard.shouldBlockPointer(130, 'c'), false);
    clock.advance(450);
    assert.equal(guard.shouldBlockPointer(75, 'a'), false);
  });
}

test('a filtered rename and a successful Undo exempt only their own row change and scroll clamp', () => {
  const guard = new SidebarShiftGuard();
  const before = { visibleTop: 55, visibleBottom: 220 };
  const after = { visibleTop: 0, visibleBottom: 220 };
  for (const [from, to, change] of [
    ['abcd', 'bcd', { removed: 'a' }],
    ['bcd', 'abcd', { inserted: 'a' }],
    ['abcd', 'abcd', { inserted: 'a' }],
  ] as const) {
    guard.refreshBaseline(orderedRows(from), before);
    assert.equal(guard.reconcile(orderedRows(to), after, change), false);
    guard.refreshBaseline(orderedRows(from), before);
    assert.ok(guard.reconcile(orderedRows(to.replace('bc', 'cb')), after, change));
  }
  guard.refreshBaseline(orderedRows('abcd'));
  assert.ok(guard.reconcile(orderedRows('bacd'), undefined, { inserted: 'a' }), 'a later reorder of the restored row still guards');
});

test('removing a row above a clamped viewport leaves the same rows under the pointer', () => {
  const guard = new SidebarShiftGuard();
  guard.reconcile(orderedRows('abcde'), { visibleTop: 165, visibleBottom: 275 });
  assert.equal(guard.reconcile(orderedRows('bcde'), { visibleTop: 110, visibleBottom: 220 }), false);
});

test('scroll anchoring after a background unpin guards the replacement Pin within the scroll range', () => {
  const guard = new SidebarShiftGuard();
  const rows = (order: string) => new Map([...order].map((id, i) => [id, rowRect(2 + i * 60, 57)]));
  // The four most recent tasks are a–d. Unpinning 3 moves it below 2.
  const before = rows('3abcd12456789');
  const pointerY = before.get('5')!.contentTop - 340 + 20;
  guard.refreshBaseline(before, { visibleTop: 340, visibleBottom: 627 });
  assert.ok(guard.reconcile(rows('abcd123456789'), { visibleTop: 280, visibleBottom: 567 }));
  assert.ok(guard.isRowGuarded('4'), 'same content position, now under the pointer');
  assert.ok(guard.shouldBlockPointer(280 + pointerY));
  assert.equal(guard.shouldBlockPointer(322, '2'), false, 'anchor row stayed stationary');
});

test('anchoring keeps a stationary visible row clickable after both offscreen insertion and removal', () => {
  const guard = new SidebarShiftGuard();
  const initial = orderedRows('abcdefghijklm');
  const viewport = { visibleTop: 330, visibleBottom: 550 };
  guard.refreshBaseline(initial, viewport);
  assert.equal(guard.reconcile(orderedRows('xabcdefghijklm'), { visibleTop: 385, visibleBottom: 605 }), false);
  assert.equal(guard.shouldBlockPointer(460, 'h'), false);
  assert.equal(guard.reconcile(initial, viewport), false);
  assert.equal(guard.shouldBlockPointer(405, 'h'), false);
});

const sidebarSnapshot = { tasks: [...'abcd'].map(id => ({ id, title: id })), pinnedTaskIds: [] as string[] };
for (const pollFirst of [true, false]) {
  for (const kind of ['pin', 'archive']) {
    test(`${kind} exempts its own transition once (${pollFirst ? 'poll' : 'POST'} first)`, () => {
      const guard = new SidebarShiftGuard();
      guard.reconcile(orderedRows('abcd'));
      const mutations = new PendingSidebarMutations();
      const mutation = mutations.register(kind === 'pin' ? { taskId: 'c', pinned: true } : { taskId: 'c', archived: true, archiveSeq: 0 });
      const next = kind === 'pin' ? { ...sidebarSnapshot, pinnedTaskIds: ['c'] } :
        { tasks: sidebarSnapshot.tasks.map(task => task.id === 'c' ? { ...task, archivedAt: 42 } : task) };
      assert.equal(mutations.consume(sidebarSnapshot, sidebarSnapshot).size, 0);
      if (!pollFirst) mutation.confirm();
      const ids = mutations.consume(sidebarSnapshot, next);
      assert.deepEqual(ids, new Set(['c']));
      assert.equal(guard.reconcile(orderedRows(kind === 'pin' ? 'cabd' : 'abd'), undefined, ids), false);
      assert.equal(guard.shouldBlockPointer(75, 'b'), false);
      if (pollFirst) mutation.confirm();
      assert.equal(mutations.consume(sidebarSnapshot, next).size, 0);
    });
  }
}

for (const kind of ['pin', 'rename']) {
  test(`overlapping ${kind} saves survive a slow replacement refresh until both transitions commit`, async () => {
    const clock = makeFakeClock();
    const mutations = new PendingSidebarMutations(clock.now);
    const save = (taskId: string) =>
      mutations.register(kind === 'pin' ? { taskId, pinned: true } : { taskId, title: taskId + ' edited' }).confirm();
    save('d');
    const superseded = mutations.trackRefresh(Promise.resolve());
    save('c');
    let release!: () => void;
    const replacement = mutations.trackRefresh(new Promise<void>(resolve => { release = resolve; }));
    await superseded;
    clock.advance(5_500);
    assert.equal(mutations.consume(sidebarSnapshot, sidebarSnapshot).size, 0);
    const next = kind === 'pin' ? { ...sidebarSnapshot, pinnedTaskIds: ['d', 'c'] } : {
      tasks: sidebarSnapshot.tasks.map(task => 'dc'.includes(task.id) ? { ...task, title: task.title + ' edited' } : task),
    };
    const ids = mutations.consume(sidebarSnapshot, next);
    release();
    await replacement;
    assert.deepEqual(ids, new Set(['d', 'c']));
    const guard = new SidebarShiftGuard();
    guard.reconcile(orderedRows('abcd'));
    assert.equal(guard.reconcile(orderedRows('dcab'), undefined, ids), false);
    guard.reset();
    guard.reconcile(orderedRows('abcd'));
    assert.ok(guard.reconcile(orderedRows('dcba'), undefined, ids), 'unrelated swap in the same commit');
    assert.equal(mutations.consume(sidebarSnapshot, next).size, 0, 'each exemption is used once');
  });
}

for (const outcome of ['returned unchanged', 'failed']) {
  test(`a refresh that ${outcome} cannot carry an expired exemption into a later poll`, async () => {
    const clock = makeFakeClock();
    const mutations = new PendingSidebarMutations(clock.now);
    mutations.register({ taskId: 'a', pinned: true }).confirm();
    const read = mutations.trackRefresh(Promise.resolve().then(() => {
      clock.advance(5_500);
      if (outcome === 'failed') throw new Error('offline');
    }));
    if (outcome === 'failed') await assert.rejects(read, /offline/);
    else await read;
    await mutations.trackRefresh(Promise.resolve().then(() => {
      const next = { ...sidebarSnapshot, pinnedTaskIds: ['a'] };
      assert.equal(mutations.consume(sidebarSnapshot, next).size, 0);
    }));
  });
}

test('unobserved saves expire from confirmation, independently of later saves', () => {
  const clock = makeFakeClock();
  const mutations = new PendingSidebarMutations(clock.now);
  const first = mutations.register({ taskId: 'a', pinned: true });
  clock.advance(10_000);
  first.confirm();
  clock.advance(4_000);
  mutations.register({ taskId: 'b', pinned: true }).confirm();
  clock.advance(1_000);
  const next = { ...sidebarSnapshot, pinnedTaskIds: ['a', 'b'] };
  assert.deepEqual(mutations.consume(sidebarSnapshot, next), new Set(['b']));
});

test('pending mutations require the expected field on the acted task and retire on failure', () => {
  const mutations = new PendingSidebarMutations();
  const undo = mutations.register({ taskId: 'c', archived: false, archiveSeq: 0 });
  const rename = mutations.register({ taskId: 'b', title: 'renamed' });
  const fail = mutations.register({ taskId: 'a', pinned: true });
  const archived = { tasks: sidebarSnapshot.tasks.map(task => task.id === 'c' ? { ...task, archivedAt: 42 } : task) };
  assert.equal(mutations.consume(sidebarSnapshot, archived).size, 0, 'opposite transition');
  fail.cancel();
  const next = { tasks: sidebarSnapshot.tasks.map(task => task.id === 'b' ? { ...task, title: 'renamed' } : task), pinnedTaskIds: ['a'] };
  const ids = mutations.consume(archived, next);
  assert.deepEqual(ids, new Set(['b', 'c']));
  undo.confirm();
  rename.confirm();
  assert.equal(mutations.consume(archived, next).size, 0);
  const guard = new SidebarShiftGuard();
  guard.reconcile(orderedRows('abd'));
  assert.ok(guard.reconcile(orderedRows('bcda'), undefined, ids), 'unrelated a/d swap stays guarded');
});

test('Archive exempts only the removal commit, preserving shifts during the POST and timeline refresh', () => {
  const clock = makeFakeClock();
  const guard = new SidebarShiftGuard({ now: clock.now });
  guard.reconcile(orderedRows('abcd'));
  // Waiting for Archive c to return cannot disable an unrelated reorder.
  clock.advance(1200);
  assert.ok(guard.reconcile(orderedRows('bacd')));
  assert.ok(guard.shouldBlockPointer(20, 'b'));
  guard.recordBlockedPointer(null, 'b', 20, 1);
  clock.advance(100);
  assert.equal(guard.reconcile(orderedRows('bad'), undefined, new Set(['c'])), false);
  assert.ok(guard.shouldBlockPointer(20, 'b'), 'the removal must preserve an existing guard');
  assert.equal(guard.shouldBlockPointer(130, 'd'), false, 'only shifted background rows are guarded');
  clock.advance(401);
  assert.equal(guard.isActive(), false);
  guard.releaseBlockedPointer(1);
  assert.ok(guard.consumeBlockedPointerClick(null, 'b', 20, 1));
  // The timeline refresh is still pending after the archive was committed.
  assert.ok(guard.reconcile(orderedRows('dba')));
  assert.ok(guard.shouldBlockPointer(20, 'd'));
});

test('SidebarShiftGuard checks the order of all other tasks in the same commit as a user edit', () => {
  for (const [before, expected, mixed] of [
    ['abcd', 'abd', 'bad'], // Archive or delete c.
    ['cad', 'ad', 'bad'], // A new row replaces c in place.
    ['abd', 'cabd', 'bcad'], // Restore c.
    ['abcd', 'cabd', 'bcad'], // Pin or rename c.
  ]) {
    const guard = new SidebarShiftGuard();
    guard.reconcile(orderedRows(before));
    assert.equal(guard.reconcile(orderedRows(expected), undefined, new Set(['c'])), false);
    assert.equal(guard.isActive(), false);
    assert.ok(guard.reconcile(orderedRows(mixed)), 'the next poll has no grace period');
    guard.reset();
    guard.reconcile(orderedRows(before));
    assert.ok(guard.reconcile(orderedRows(mixed), undefined, new Set(['c'])));
    assert.ok(guard.shouldBlockPointer(20, 'b'), 'unexpected replacement at the top is guarded');
  }
});

test('SidebarShiftGuard excludes open menu targets', () => {
  // Open menu target detection excludes menu items while keeping task links guarded.
  const menuTarget = { nodeType: 1, closest: (sel: string) => sel.includes('[role="menuitem"]') ? ({} as Element) : null };
  const rowTarget = { nodeType: 1, closest: () => null };
  assert.equal(isOpenMenuTarget(menuTarget as unknown as EventTarget), true);
  assert.equal(isOpenMenuTarget(rowTarget as unknown as EventTarget), false);
});

test('isPointerActivatedClick distinguishes pointer clicks from keyboard activation', () => {
  assert.equal(isPointerActivatedClick({ detail: 1, pointerType: 'mouse' }), true);
  assert.equal(isPointerActivatedClick({ detail: 1, pointerType: 'touch' }), true);
  assert.equal(isPointerActivatedClick({ detail: 0, pointerType: 'mouse' }), true);
  assert.equal(isPointerActivatedClick({ detail: 0, pointerType: '' }), false);
  assert.equal(isPointerActivatedClick({ detail: 0, pointerType: undefined }), false);
});

test('TimelineCacheStore protects active task from speculative eviction and preserves baseline for delayed partial responses', () => {
  const store = new TimelineCacheStore(8);
  const activeItems = [makeItem('active', 'm1', 'Hello', 1), makeItem('active', 'm2', 'World', 2)];

  // Load initial active task timeline.
  const initReq = store.prepareRequest('active');
  const initRes = store.applyResponse('active', initReq, { items: activeItems, revision: 'rev-a1' }, { protectedTaskId: 'active' });
  assert.equal(initRes.status, 'applied');

  // Start an incremental ?since=rev-a1 request on 'active'.
  const delayedIncremental = store.prepareRequest('active');
  assert.equal(delayedIncremental.since, 'rev-a1');
  assert.deepEqual(delayedIncremental.baselineItems, activeItems);

  // Speculatively prefetch 8 other tasks while the active request is delayed.
  for (let i = 1; i <= 8; i++) {
    const id = `other-${i}`;
    const req = store.prepareRequest(id);
    store.applyResponse(id, req, { items: [makeItem(id, `o-${i}`, `Task ${i}`, i)], revision: `rev-${i}` }, { protectedTaskId: 'active' });
  }
  assert.equal(store.size(), 8, 'cache stays bounded at 8 items');
  assert.equal(store.has('active'), true, 'active task must be protected from speculative eviction');

  // Even if 'active' had somehow been evicted (e.g. switched away and 8 other tasks filled cache),
  // applying the delayed empty partial response MUST preserve the retained baseline and NEVER erase to [].
  const otherReq = store.prepareRequest('other-9');
  store.applyResponse('other-9', otherReq, { items: [makeItem('other-9', 'o-9', 'Task 9', 9)], revision: 'rev-9' }, { protectedTaskId: 'other-9' });
  const partialRes = store.applyResponse('active', delayedIncremental, { items: [], revision: 'rev-a1', partial: true }, { protectedTaskId: 'active' });
  assert.equal(partialRes.status, 'applied');
  assert.deepEqual(partialRes.items, activeItems, 'delayed empty partial response must preserve baseline items');

  // A partial response with NO baseline must signal missing_baseline so the caller fetches full items.
  const coldReq = store.prepareRequest('cold-task');
  assert.equal(coldReq.since, undefined);
  const coldPartial = store.applyResponse('cold-task', coldReq, { items: [], revision: 'rev-cold', partial: true });
  assert.equal(coldPartial.status, 'missing_baseline');
  assert.equal(store.has('cold-task'), false);

  // An obsolete earlier response arriving after a newer revision must be rejected.
  const newerReq = store.prepareRequest('active');
  store.applyResponse('active', newerReq, { items: [makeItem('active', 'm3', 'Newer', 3)], revision: 'rev-a2', partial: true }, { protectedTaskId: 'active' });
  const staleRes = store.applyResponse('active', delayedIncremental, { items: [], revision: 'rev-a1', partial: true }, { protectedTaskId: 'active' });
  assert.equal(staleRes.status, 'obsolete');
  assert.equal(store.get('active')?.length, 3, 'stale response must not overwrite newer timeline');
});

test('PausableDismissTimer pauses on hover/focus and resumes with exact remaining time', () => {
  const clock = makeFakeClock();
  let expired = 0;
  const timer = new PausableDismissTimer(
    SIDEBAR_UNDO_DURATION_MS,
    () => { expired += 1; },
    { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer },
  );

  timer.start();
  clock.advance(2000);
  assert.equal(expired, 0);
  assert.equal(timer.getRemainingMs(), 3000);

  // Pause (hover or focus enters notice): must not expire even after 10s.
  timer.pause();
  clock.advance(10_000);
  assert.equal(expired, 0);
  assert.equal(timer.getRemainingMs(), 3000);

  // Resume (hover and focus leave): expires after remaining 3000ms.
  timer.resume();
  clock.advance(2999);
  assert.equal(expired, 0);
  clock.advance(1);
  assert.equal(expired, 1);
  assert.equal(timer.getRemainingMs(), 0);
});

test('TaskPrefetcher honors hover delay, immediate pointerdown, leave grace, foreground promotion on select, and offline safety', async () => {
  const loads: string[] = [];
  const noteLoads: string[] = [];
  const aborted: string[] = [];
  let online = true;
  let activeTask = 't-active';
  const resolvers = new Map<string, () => void>();

  const prefetcher = new TaskPrefetcher({
    hoverDelayMs: 30,
    leaveGraceMs: 80,
    freshMs: 3000,
    canPrefetch: id => online && id !== activeTask,
    loadTimeline: (taskId, signal) => new Promise<TimelineItem[] | null>(resolve => {
      loads.push(taskId);
      signal.addEventListener('abort', () => {
        aborted.push(taskId);
        resolve(null);
      });
      resolvers.set(taskId, () => {
        const items: TimelineItem[] = taskId === 't-notes'
          ? [{ id: 'u1', taskId, type: 'user', text: 'Address notes', createdAt: 1, meta: { notes: [{ id: 'n1', where: 'Page 1', quote: 'x', comment: 'y' }] } }]
          : [{ id: 'u1', taskId, type: 'user', text: 'Plain chat', createdAt: 1 }];
        resolve(items);
      });
    }),
    loadNoteResults: async (taskId, _items, _meta, signal) => {
      if (!signal.aborted) noteLoads.push(taskId);
    },
  });

  // 1. Active task is never prefetched.
  prefetcher.onPointerEnter('t-active');
  prefetcher.onPointerDown('t-active');
  assert.deepEqual(loads, []);

  // 2. Quick graze (< hoverDelayMs) cancels before any fetch fires.
  prefetcher.onPointerEnter('t-graze');
  assert.equal(prefetcher.isPendingHover('t-graze'), true);
  await new Promise(r => setTimeout(r, 10));
  prefetcher.onPointerLeave('t-graze');
  await new Promise(r => setTimeout(r, 40));
  assert.deepEqual(loads, []);

  // 3. Hover past delay triggers timeline fetch; plain task does NOT fetch note-results.
  prefetcher.onPointerEnter('t-plain', { updatedAt: 100 });
  await new Promise(r => setTimeout(r, 45));
  assert.deepEqual(loads, ['t-plain']);
  resolvers.get('t-plain')?.();
  await prefetcher.getInFlight('t-plain');
  assert.deepEqual(noteLoads, []);

  // 4. Pointerdown triggers immediately without waiting for hover delay; task with notes also prefetches note-results.
  prefetcher.onPointerDown('t-notes', { updatedAt: 200 });
  assert.deepEqual(loads, ['t-plain', 't-notes']);
  resolvers.get('t-notes')?.();
  await prefetcher.getInFlight('t-notes');
  assert.deepEqual(noteLoads, ['t-notes']);

  // 5. Leaving while in-flight keeps speculative prefetch alive briefly, then aborts after leaveGraceMs.
  prefetcher.onPointerDown('t-slow', { updatedAt: 300 });
  assert.equal(prefetcher.isInFlight('t-slow'), true);
  prefetcher.onPointerLeave('t-slow');
  await new Promise(r => setTimeout(r, 25));
  assert.deepEqual(aborted, [], 'in-flight prefetch stays alive during grace window');
  await new Promise(r => setTimeout(r, 75));
  assert.deepEqual(aborted, ['t-slow'], 'in-flight prefetch aborts after grace window expires');

  // 6. Selecting a task promotes its request to foreground ownership so a subsequent pointerleave NEVER aborts it.
  prefetcher.onPointerDown('t-select', { updatedAt: 400 });
  prefetcher.onTaskSelected('t-select', { updatedAt: 400 });
  assert.equal(prefetcher.isPromoted('t-select'), true);
  prefetcher.onPointerLeave('t-select');
  await new Promise(r => setTimeout(r, 110));
  assert.equal((aborted as string[]).includes('t-select'), false, 'pointerleave after selecting task must not abort promoted request');
  resolvers.get('t-select')?.();
  await prefetcher.getInFlight('t-select');

  // 7. Selecting a new task cancels a previously promoted foreground request.
  prefetcher.onPointerDown('t-prev-selected', { updatedAt: 450 });
  prefetcher.onTaskSelected('t-prev-selected', { updatedAt: 450 });
  const promoted = prefetcher.getInFlight('t-prev-selected');
  prefetcher.onTaskSelected('t-other');
  assert.equal(await promoted, 'cancelled');
  assert.equal((aborted as string[]).includes('t-prev-selected'), true, 'switching selection aborts previously promoted task');

  // 8. Offline state skips prefetch cleanly.
  online = false;
  prefetcher.onPointerDown('t-offline', { updatedAt: 500 });
  assert.equal((loads as string[]).includes('t-offline'), false);
  prefetcher.cancelAll();

  // Check default constants match spec.
  assert.equal(PREFETCH_HOVER_DELAY_MS, 150);
  assert.equal(PREFETCH_LEAVE_GRACE_MS, 1000);
});

test('an incremental hover failure stays silent and a promoted retry reports the failure despite cached items', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = new TimelineCacheStore();
  const items = [makeItem('a', 'draft', 'Draft')];
  store.applyResponse('a', store.prepareRequest('a'), { revision: '1', items });
  const error = new Error('Timeline unavailable');
  const prefetcher = new TaskPrefetcher({
    canPrefetch: () => true,
    loadTimeline: async (id, signal, isPromoted) => {
      await store.read(id, signal, async since => {
        assert.equal(since, '1');
        throw error;
      }, () => 'b', isPromoted);
      return null;
    },
  });
  prefetcher.onPointerEnter('a');
  t.mock.timers.tick(PREFETCH_HOVER_DELAY_MS);
  const hover = prefetcher.getInFlight('a');
  assert.ok(hover);
  assert.equal(await hover, undefined);
  assert.equal(store.getError('a'), undefined);
  assert.equal(prefetcher.isInFlight('a'), false);
  prefetcher.onPointerDown('a');
  prefetcher.onTaskSelected('a');
  assert.deepEqual(await prefetcher.getInFlight('a'), { ok: false, error });
  assert.equal(store.getError('a'), error.message);
  assert.equal(store.get('a'), items);
  assert.equal(store.needsResync('a'), false);
});

test('hasNoteResultItems and noteResultsCacheKey track note metadata freshness', () => {
  const plain: TimelineItem[] = [{ id: '1', taskId: 't1', type: 'user', text: 'Polish abstract', createdAt: 1 }];
  const withNotes: TimelineItem[] = [{
    id: '2',
    taskId: 't2',
    type: 'user',
    text: 'Please revise',
    createdAt: 2,
    meta: { notes: [{ id: 'n1', where: 'Page 1', quote: 'foo', comment: 'bar' }] },
  }];
  assert.equal(hasNoteResultItems(plain), false);
  assert.equal(hasNoteResultItems(withNotes), true);

  const keyA = noteResultsCacheKey(withNotes, { updatedAt: 100, reviewRound: 1, reviewCounts: { pending: 2 } });
  const keyB = noteResultsCacheKey(withNotes, { updatedAt: 101, reviewRound: 1, reviewCounts: { pending: 2 } });
  const keyC = noteResultsCacheKey(withNotes, { updatedAt: 100, reviewRound: 2, reviewCounts: { pending: 2 } });
  assert.notEqual(keyA, keyB);
  assert.notEqual(keyA, keyC);
});

test('selection shares pending notes while the timeline and subsequent polls proceed independently', async () => {
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const calls: AbortSignal[] = [];
  const notes = new NoteResultsCache(async (_id, signal) => {
    calls.push(signal);
    await hold;
    return { notes: [] };
  });
  const items: TimelineItem[] = [{
    id: 'u1', taskId: 'a', type: 'user', text: 'Review', createdAt: 1,
    meta: { notes: [{ id: 'n1', where: 'Page 1', quote: 'x', comment: 'y' }] },
  }];
  const meta = { updatedAt: 42 };
  const key = noteResultsCacheKey(items, meta);
  const prefetcher = new TaskPrefetcher({
    canPrefetch: () => true,
    loadTimeline: async () => items,
    loadNoteResults: async (id, rows, info, signal) => {
      await notes.read(id, noteResultsCacheKey(rows, info), signal);
    },
  });
  prefetcher.onPointerDown('a', meta);
  const timeline = prefetcher.getInFlight('a');
  assert.ok(timeline);
  await timeline;
  assert.equal(calls.length, 1);
  assert.equal(prefetcher.getInFlight('a'), undefined, 'polling no longer waits on speculation');
  prefetcher.onTaskSelected('a');
  const selected = notes.read('a', key);
  assert.equal(selected, notes.read('a', key));
  assert.equal(calls.length, 1);
  prefetcher.onTaskSelected('b');
  assert.equal(calls[0].aborted, false, 'a mounted reader now owns the request');
  const updated = notes.read('a', noteResultsCacheKey(items, { updatedAt: 43 }));
  assert.equal(calls.length, 2, 'a changed key must not share the old request');
  release();
  await Promise.all([selected, updated]);
});

test('note prefetch expires even without a task revision and foreground reloads bypass consumed results', async () => {
  const clock = makeFakeClock();
  let reads = 0;
  const notes = new NoteResultsCache(async () => { reads++; return { notes: [] }; }, clock.now);
  const { signal } = new AbortController();
  const first = await notes.read('a', 'same', signal);
  clock.advance(PREFETCH_FRESH_MS - 1);
  assert.equal(await notes.read('a', 'same', signal), first);
  clock.advance(1);
  const second = await notes.read('a', 'same', signal);
  assert.notEqual(second, first);
  assert.equal(await notes.read('a', 'same'), second);
  assert.equal(reads, 2);
  await notes.read('a', 'same');
  assert.equal(reads, 3, 'an explicit reload after a local mutation must read again');
  await notes.read('b', 'same', signal);
  clock.advance(PREFETCH_FRESH_MS);
  await notes.read('b', 'same');
  assert.equal(reads, 5, 'direct selection also revalidates stale notes');
});

for (const source of ['hover', 'foreground', 'completed']) {
  test(`selection revalidates an aged ${source} note read from its start time`, async () => {
    const clock = makeFakeClock();
    const held = gate();
    const calls: { signal: AbortSignal; background: boolean }[] = [];
    const note = { key: 'item:0', note: { id: 'note' }, returned: false } as NoteResult;
    const returned = { ...note, returned: true, undoReturnAt: 42 };
    const cache = new NoteResultsCache(async (_id, signal, background) => {
      calls.push({ signal, background });
      if (calls.length === 1) {
        await held.promise; // Simulate a transport that ignores abort.
        return { notes: [note] };
      }
      return { notes: [returned] };
    }, clock.now);
    const old = cache.read('a', 'same', source === 'foreground' ? undefined : new AbortController().signal);
    clock.advance(PREFETCH_FRESH_MS - 1);
    if (source === 'completed') {
      held.release();
      await old;
    } else if (source === 'foreground') {
      assert.equal(cache.read('a', 'same'), old);
    }
    clock.advance(1);
    const finish = cache.beginReturn('a', note)!;
    const errors: string[] = [];
    cache.subscribe('a', () => {}, update => { if (update.error) errors.push(update.error); });
    const fresh = cache.read('a', 'same');
    assert.notEqual(fresh, old);
    assert.equal(cache.read('a', 'same'), fresh);
    assert.deepEqual(calls.map(call => call.background), [source !== 'foreground', false]);
    assert.equal(calls[0].signal.aborted, source !== 'completed');
    assert.deepEqual((await fresh).notes, [returned]);
    held.release();
    await old;
    finish(undefined, 'Retry');
    assert.deepEqual(errors, [], 'the late read cannot roll back a confirmed return');
    assert.deepEqual((await cache.read('a', 'same')).notes, [returned], 'no obsolete prefetch remains');
  });
}

test('timeline freshness runs from request start for both completed and pending hovers', async () => {
  const clock = makeFakeClock();
  const held = gate();
  const requests: AbortSignal[] = [];
  const prefetcher = new TaskPrefetcher({
    now: clock.now, canPrefetch: () => true,
    loadTimeline: async (_id, signal) => {
      requests.push(signal);
      await held.promise;
      return [];
    },
  });
  prefetcher.onPointerDown('a');
  const completed = prefetcher.getInFlight('a');
  clock.advance(PREFETCH_FRESH_MS - 1);
  held.release();
  await completed;
  prefetcher.onPointerDown('a');
  assert.equal(requests.length, 1, 'recently started reads still deduplicate');
  clock.advance(1);
  prefetcher.onPointerDown('a');
  assert.equal(requests.length, 2, 'completion did not restart the freshness window');
  const stale = prefetcher.getInFlight('a');
  clock.advance(PREFETCH_FRESH_MS);
  prefetcher.onTaskSelected('a');
  assert.equal(prefetcher.getInFlight('a'), undefined);
  assert.equal(requests.at(-1)?.aborted, true);
  assert.equal(await stale, 'cancelled');
});

test('reselecting keeps a promoted foreground timeline even after the hover deadline', async () => {
  const clock = makeFakeClock();
  const held = gate();
  const prefetcher = new TaskPrefetcher({
    now: clock.now, canPrefetch: () => true,
    loadTimeline: async () => { await held.promise; return []; },
  });
  const meta = { updatedAt: 1 };
  prefetcher.onPointerDown('a', meta);
  const foreground = prefetcher.getInFlight('a');
  prefetcher.onTaskSelected('a', meta);
  clock.advance(PREFETCH_FRESH_MS + 200);
  prefetcher.onTaskSelected('a', { updatedAt: 2 });
  held.release();
  assert.equal(prefetcher.getInFlight('a'), foreground);
  assert.deepEqual(await foreground, { ok: true });
});

for (const change of [{ updatedAt: 2 }, { status: 'reviewing' }] as const) {
  test(`a change to ${Object.keys(change)[0]} invalidates a recent hover before promotion`, async () => {
    const clock = makeFakeClock();
    const held = gate();
    const requests: AbortSignal[] = [];
    const prefetcher = new TaskPrefetcher({
      now: clock.now, canPrefetch: () => true,
      loadTimeline: async (_id, signal) => { requests.push(signal); await held.promise; return []; },
    });
    const meta = { updatedAt: 1, status: 'running' } as const;
    prefetcher.onPointerDown('a', meta);
    const stale = prefetcher.getInFlight('a');
    clock.advance(600);
    prefetcher.onTaskSelected('a', { ...meta, ...change });
    held.release();
    assert.equal(requests[0].aborted, true);
    assert.equal(prefetcher.getInFlight('a'), undefined);
    assert.equal(await stale, 'cancelled');
    prefetcher.onPointerDown('b', meta);
    await prefetcher.getInFlight('b');
    prefetcher.onPointerDown('b', { ...meta, ...change });
    assert.equal(requests.length, 3, 'completed previews use the same metadata check');
  });
}

test('a delayed promoted timeline does not repeat fresh foreground note reads', async () => {
  const clock = makeFakeClock();
  const calls: boolean[] = [];
  const cache = new NoteResultsCache(async (_id, _signal, background) => {
    calls.push(background);
    return { notes: [] };
  }, clock.now);
  const items: TimelineItem[] = [{
    id: 'u1', taskId: 'a', type: 'user', text: 'Review', createdAt: 1,
    meta: { notes: [{ id: 'n1', where: 'Page 1', quote: 'x', comment: 'y' }] },
  }];
  const held = gate();
  const prefetcher = new TaskPrefetcher({
    now: clock.now, canPrefetch: () => true,
    loadTimeline: async () => { await held.promise; return items; },
    loadNoteResults: (id, rows, info, signal, promoted) =>
      cache.prefetch(id, noteResultsCacheKey(rows, info), signal, promoted),
  });
  prefetcher.onPointerDown('a');
  prefetcher.onTaskSelected('a');
  const timeline = prefetcher.getInFlight('a');
  const key = noteResultsCacheKey(items, {});
  await cache.read('a', key);
  clock.advance(200);
  held.release();
  await timeline;
  assert.deepEqual(calls, [false]);
  await cache.read('a', key);
  assert.deepEqual(calls, [false, false], 'explicit reloads still reach the server');
});

test('promoted note lookups respect the original deadline, key and invalidation', async () => {
  const clock = makeFakeClock();
  const calls: boolean[] = [];
  const cache = new NoteResultsCache(async (_id, _signal, background) => {
    calls.push(background);
    return { notes: [] };
  }, clock.now);
  const { signal } = new AbortController();
  const read = cache.read('a', 'initial');
  const pending = cache.prefetch('a', 'initial', signal, true);
  clock.advance(PREFETCH_FRESH_MS - 1);
  await Promise.all([read, pending]);
  await cache.prefetch('a', 'initial', signal, true);
  assert.deepEqual(calls, [false], 'pending and freshly completed reads both count');
  clock.advance(1);
  await cache.prefetch('a', 'initial', signal, true);
  assert.deepEqual(calls, [false, true], 'completion does not extend freshness');
  await cache.read('a', 'initial');
  await cache.prefetch('a', 'initial', signal, true);
  assert.equal(calls.length, 2, 'claiming a prefetch keeps its original timestamp');
  await cache.prefetch('a', 'changed', signal, true);
  assert.equal(calls.length, 3, 'a different note signature requires a new read');
  await cache.read('a', 'changed');
  cache.invalidateNoteResults('a');
  await cache.prefetch('a', 'changed', signal, true);
  assert.deepEqual(calls, [false, true, true, true]);
});

test('a mounted secondary chat receives the winning prefetch before its obsolete final response', () => {
  const store = new TimelineCacheStore();
  const initial = [makeItem('a', 'first', 'Draft')];
  store.applyResponse('a', store.prepareRequest('a'), { items: initial, revision: '1' });
  const snapshots: TimelineItem[][] = [];
  const unsubscribe = store.subscribe('a', items => snapshots.push(items));
  const delayed = store.prepareRequest('a');
  const reply = makeItem('a', 'final', 'Final reply', 2);
  store.applyResponse('b', store.prepareRequest('b'), { items: [] });
  store.applyResponse('a', store.prepareRequest('a'), { items: [reply], revision: '2', partial: true });
  assert.deepEqual(snapshots, [initial, [...initial, reply]]);
  assert.equal(store.applyResponse('a', delayed, { items: [], revision: '1', partial: true }).status, 'obsolete');
  assert.equal(snapshots.at(-1), store.get('a'));
  unsubscribe();
  store.applyResponse('a', store.prepareRequest('a'), { items: [] });
  assert.equal(snapshots.length, 2);
});

for (const failFirst of [true, false]) {
  test(`a final refresh fails ${failFirst ? 'before' : 'after'} a newer hover commits`, async () => {
    const store = new TimelineCacheStore();
    const first = makeItem('a', 'first', 'Draft');
    const final = makeItem('a', 'final', 'Final reply', 2);
    store.applyResponse('a', store.prepareRequest('a'), { revision: '1', items: [first] });
    const events: string[] = [];
    const unsubscribe = store.subscribe('a', items => events.push(items.at(-1)!.text));
    const failure = gate();
    const refresh = store.read('a', new AbortController().signal, async since => {
      assert.equal(since, '1');
      await failure.promise;
      throw new Error('503');
    }, () => 'b');
    const hover = store.prepareRequest('a');
    const commit = () => store.applyResponse('a', hover, { partial: true, revision: '2', items: [final] });
    if (!failFirst) commit();
    failure.release();
    if (failFirst) {
      await assert.rejects(refresh, /503/, 'a pending hover cannot hide a real failure');
      commit();
    } else {
      assert.equal((await refresh).status, 'obsolete');
    }
    assert.deepEqual(events, ['Draft', 'Final reply']);
    assert.equal(store.getError('a'), undefined);
    assert.equal(store.getRevision('a'), '2');
    assert.equal(store.needsResync('a'), false);
    unsubscribe();
  });
}

for (const failFirst of [true, false]) {
  for (const empty of [true, false]) {
    test(`a final 503 survives an older ${empty ? 'empty' : 'interim'} hover committed ${failFirst ? 'after' : 'before'} it`, async () => {
      const store = new TimelineCacheStore();
      const first = makeItem('a', 'first', 'Draft');
      const interim = makeItem('a', 'reply', 'Interim reply', 2);
      const final = { ...interim, text: 'Final reply' };
      store.applyResponse('a', store.prepareRequest('a'), { revision: '1', items: [first] });
      const publications: (string | undefined)[] = [];
      const unsubscribe = store.subscribe('a', () => publications.push(store.getError('a')));
      const hover = store.prepareRequest('a');
      const revision = empty ? '1' : '2';
      const commit = () => store.applyResponse('a', hover, { partial: true, revision, items: empty ? [] : [interim] });
      const failure = gate();
      const refresh = store.read('a', new AbortController().signal, async () => {
        await failure.promise;
        throw new Error('503');
      }, () => 'b');
      if (!failFirst) commit();
      failure.release();
      await assert.rejects(refresh, /503/);
      if (failFirst) commit();
      assert.deepEqual(publications, [undefined, failFirst ? '503' : undefined]);
      assert.equal(store.getError('a'), '503');
      await store.read('a', new AbortController().signal, async since => {
        assert.equal(since, revision);
        return { partial: true, revision: '3', items: [final] };
      }, () => 'b');
      assert.deepEqual(store.get('a'), [first, final]);
      assert.equal(publications.length, 3);
      assert.equal(publications.at(-1), undefined);
      unsubscribe();
    });
  }
}

for (const hoverFirst of [true, false]) {
  for (const kind of ['delta', 'snapshot', 'unchanged']) {
    test(`a matching ${kind} clears a 503 when ${hoverFirst ? 'hover' : 'Retry'} finishes first`, async () => {
      const store = new TimelineCacheStore();
      const first = makeItem('a', 'first', 'Draft');
      const final = makeItem('a', 'reply', 'Final reply', 2);
      const initial = kind === 'unchanged' ? [first, final] : [first];
      store.applyResponse('a', store.prepareRequest('a'), { revision: '1', items: initial });
      const publications: (string | undefined)[] = [];
      const unsubscribe = store.subscribe('a', () => publications.push(store.getError('a')));
      const hover = store.prepareRequest('a');
      await assert.rejects(store.read('a', new AbortController().signal, async () => {
        throw new Error('503');
      }, () => 'b'), /503/);
      const retry = store.prepareRequest('a');
      assert.equal(retry.since, '1');
      const response = {
        partial: kind !== 'snapshot', revision: kind === 'unchanged' ? '1' : '2',
        items: kind === 'unchanged' ? [] : kind === 'snapshot' ? [first, final] : [final],
      };
      const [earlier, later] = hoverFirst ? [hover, retry] : [retry, hover];
      store.applyResponse('a', earlier, response);
      assert.equal(store.getError('a'), hoverFirst ? '503' : undefined);
      store.applyResponse('a', later, response);
      assert.deepEqual(publications, hoverFirst ? [undefined, '503', undefined] : [undefined, undefined]);
      assert.equal(store.getError('a'), undefined);
      assert.deepEqual(store.get('a'), [first, final]);
      assert.equal(store.getRevision('a'), response.revision);
      unsubscribe();
    });
  }
}

test('a matching delta supersedes an older failure still in flight', async () => {
  const store = new TimelineCacheStore();
  store.applyResponse('a', store.prepareRequest('a'), { revision: '1', items: [] });
  const hover = store.prepareRequest('a');
  const failure = gate();
  const delayed = store.read('a', new AbortController().signal, async () => {
    await failure.promise;
    throw new Error('503');
  }, () => 'b');
  const latest = store.prepareRequest('a');
  const delta = { partial: true, revision: '2', items: [makeItem('a', 'reply', 'Final reply')] };
  store.applyResponse('a', hover, delta);
  store.applyResponse('a', latest, delta);
  failure.release();
  assert.equal((await delayed).status, 'obsolete');
  assert.equal(store.getError('a'), undefined);
});

test('an older successful read cannot suppress a newer foreground failure', async () => {
  const store = new TimelineCacheStore();
  const hover = store.prepareRequest('a');
  const refresh = store.read('a', new AbortController().signal, async () => {
    store.applyResponse('a', hover, { revision: '1', items: [] });
    throw new Error('offline');
  }, () => 'a');
  await assert.rejects(refresh, /offline/);
});

test('a newer incremental commit cannot suppress a failed authoritative recovery', async () => {
  const store = new TimelineCacheStore();
  store.applyResponse('a', store.prepareRequest('a'), { revision: '1', items: [] });
  const errors: string[] = [];
  const unsubscribe = store.subscribe('a', () => {}, { onError: message => errors.push(message) });
  const read = store.read('a', new AbortController().signal, async since => {
    if (since) {
      store.applyResponse('a', store.prepareRequest('a'), { partial: true, revision: '2', items: [] });
      return { partial: true, revision: '3', items: [] };
    }
    store.applyResponse('a', store.prepareRequest('a'), { partial: true, revision: '2', items: [] });
    throw new Error('Recovery failed');
  }, () => 'a');
  await assert.rejects(read, /Recovery failed/);
  assert.deepEqual(errors, ['Recovery failed']);
  assert.equal(store.needsResync('a'), true);
  unsubscribe();
});

test('a matching delta cannot clear a failed full recovery', async () => {
  const store = new TimelineCacheStore();
  store.applyResponse('a', store.prepareRequest('a'), { revision: '1', items: [] });
  const started = gate(), recovery = gate();
  const read = store.read('a', new AbortController().signal, async since => {
    if (since) {
      store.applyResponse('a', store.prepareRequest('a'), { partial: true, revision: '2', items: [] });
      return { partial: true, revision: '3', items: [] };
    }
    started.release();
    await recovery.promise;
    throw new Error('Recovery failed');
  }, () => 'a');
  await started.promise;
  const hover = store.prepareRequest('a'), selected = store.prepareRequest('a');
  const delta = { partial: true, revision: '3', items: [makeItem('a', 'reply', 'Final reply')] };
  store.applyResponse('a', hover, delta);
  recovery.release();
  await assert.rejects(read, /Recovery failed/);
  store.applyResponse('a', selected, delta);
  assert.equal(store.getError('a'), 'Recovery failed');
  assert.equal(store.needsResync('a'), true);
  const retry = store.prepareRequest('a');
  assert.equal(retry.since, undefined);
  store.applyResponse('a', retry, { revision: '3', items: delta.items });
  assert.equal(store.getError('a'), undefined);
  assert.equal(store.needsResync('a'), false);
});

test('selecting a secondary chat during full recovery keeps the winner through matching and unchanged polls', async () => {
  const store = new TimelineCacheStore();
  const first = makeItem('a', 'first', 'Draft');
  const interim = makeItem('a', 'reply', 'Interim reply', 2);
  const final = { ...interim, text: 'Final reply' };
  store.applyResponse('a', store.prepareRequest('a'), { revision: '1', items: [first] });
  const hover = store.prepareRequest('a');
  const secondary = new AbortController();
  const started = gate(), recovery = gate();
  const read = store.read('a', secondary.signal, async since => {
    if (since) return { revision: '3', partial: true, items: [final] };
    started.release();
    await recovery.promise;
    return { revision: '3', items: [first, final] };
  }, () => 'a');
  store.applyResponse('a', hover, { revision: '2', partial: true, items: [interim] });
  await started.promise;
  secondary.abort();
  const snapshots: TimelineItem[][] = [];
  const unsubscribe = store.subscribe('a', items => snapshots.push(items));
  const selected = store.prepareRequest('a');
  assert.equal(selected.since, '2');
  assert.deepEqual(snapshots, [[first, interim]]);
  recovery.release();
  await read;
  assert.deepEqual(snapshots.at(-1), [first, final]);
  const winner = store.get('a');
  const confirmation = store.applyResponse('a', selected, { revision: '3', partial: true, items: [final] });
  assert.ok(confirmation.status === 'applied' && !confirmation.changed);
  assert.equal(store.get('a'), winner);
  const poll = store.applyResponse('a', store.prepareRequest('a'), { revision: '3', partial: true, items: [] });
  assert.ok(poll.status === 'applied' && !poll.changed);
  assert.equal(snapshots.at(-1), winner);
  unsubscribe();
});

const mouseDown = { button: 0, pointerId: 1 };
const mouseClick = { nativeEvent: { detail: 1, pointerType: 'mouse' } };
const keyboardClick = { nativeEvent: { detail: 0 } };

for (const input of ['mouse', 'Space', 'Enter']) {
  test(`Undo notice ignores a ${input} press started on the previous notice`, () => {
    const pressed: UndoButtonPress = {};
    const calls: number[] = [];
    const button = (seq: number) => undoButtonHandlers(pressed, seq, () => calls.push(seq));
    const press = (seq: number) => {
      if (input === 'mouse') button(seq).onPointerDown(mouseDown);
      else button(seq).onKeyDown({ key: input === 'Space' ? ' ' : 'Enter', repeat: false, preventDefault: assert.fail });
    };
    const click = input === 'mouse' ? mouseClick : keyboardClick;
    press(1);
    if (input === 'Space') button(2).onKeyDown({ key: ' ', repeat: true, preventDefault: assert.fail });
    const release = () => {
      let canceled = false;
      if (input === 'Space') button(2).onKeyUp({ key: ' ', preventDefault: () => { canceled = true; } });
      if (!canceled) button(2).onClick(click);
    };
    release();
    assert.deepEqual(calls, []);
    assert.equal(pressed.pointerPressSeq, undefined);
    assert.equal(pressed.enterPressSeq, undefined);
    assert.equal(pressed.spacePressSeq, undefined);
    press(2);
    release();
    assert.deepEqual(calls, [2]);
  });
}

for (const action of ['Undo', 'Dismiss']) {
  test(`${action} ignores a held pointer released after notice replacement and Tab`, () => {
    const pressed: UndoButtonPress = {};
    const calls: number[] = [];
    const button = (seq: number) => undoButtonHandlers(pressed, seq, () => calls.push(seq));
    button(1).onPointerDown(mouseDown);
    button(2).onBlur();
    finishUndoPointer(pressed, { type: 'pointercancel', pointerId: 2 }, () => assert.fail());
    let frame!: () => void;
    finishUndoPointer(pressed, { type: 'pointerup', pointerId: 1 }, clear => { frame = clear; });
    button(2).onClick(mouseClick);
    assert.deepEqual(calls, []);
    button(2).onPointerDown(mouseDown);
    frame();
    assert.equal(pressed.pointerPressSeq?.seq, 2);
    button(2).onClick(mouseClick);
    assert.deepEqual(calls, [2]);
  });
}

for (const input of ['mouse', 'Space', 'Enter']) {
  test(`a held ${input} cannot retry a failed Undo on the same notice`, () => {
    const press: UndoButtonPress = {};
    let calls = 0;
    const button = undoButtonHandlers(press, 1, () => calls++);
    const enter = { key: 'Enter', repeat: false, preventDefault: assert.fail };
    const space = { ...enter, key: ' ' };
    if (input === 'mouse') button.onPointerDown(mouseDown);
    else button.onKeyDown(input === 'Space' ? space : enter);
    // Enter activates with the pointer or Space held. A pointer click can
    // likewise start the attempt while a keyboard press is outstanding.
    if (input === 'Enter') {
      button.onPointerDown(mouseDown);
      button.onClick(mouseClick);
    } else {
      button.onKeyDown(enter);
      button.onClick(keyboardClick);
      button.onKeyUp(enter);
    }
    assert.equal(calls, 1);
    if (input === 'mouse') button.onClick(mouseClick);
    else {
      let prevented = false;
      const key = input === 'Space' ? space : enter;
      button.onKeyDown({ ...key, repeat: true, preventDefault: () => { prevented = true; } });
      if (input === 'Space') button.onKeyUp({ ...space, preventDefault: () => { prevented = true; } });
      assert.ok(prevented);
      if (input === 'Enter') {
        button.onClick(keyboardClick);
        button.onKeyUp(enter);
      }
    }
    assert.equal(calls, 1);
    button.onKeyDown(enter);
    button.onClick(keyboardClick);
    assert.equal(calls, 2);
  });
}

for (const outcome of ['replacement', 'failure']) {
  test(`releasing Enter cannot unlock Space held through Undo ${outcome}`, () => {
    const press: UndoButtonPress = {};
    const calls: number[] = [];
    const button = (seq: number) => undoButtonHandlers(press, seq, () => calls.push(seq));
    const busy = undoButtonHandlers(press, null, assert.fail);
    const enter = { key: 'Enter', repeat: false, preventDefault: assert.fail };
    const space = { ...enter, key: ' ' };
    button(1).onKeyDown(enter);
    button(1).onClick(keyboardClick);
    busy.onKeyDown(space);
    busy.onKeyUp(enter);
    const seq = outcome === 'replacement' ? 2 : 1;
    const next = button(seq);
    let canceled = false;
    next.onKeyUp({ key: ' ', preventDefault: () => { canceled = true; } });
    assert.ok(canceled);
    assert.deepEqual(calls, [1]);
    next.onKeyDown(space);
    next.onKeyUp(space);
    next.onClick(keyboardClick);
    assert.deepEqual(calls, [1, seq]);
  });
}

test('fresh Enter works during a stale Space press and blur cancels both keys', () => {
  const press: UndoButtonPress = {};
  let calls = 0;
  const next = undoButtonHandlers(press, 2, () => calls++);
  const enter = { key: 'Enter', repeat: false, preventDefault: assert.fail };
  const space = { ...enter, key: ' ' };
  undoButtonHandlers(press, 1, assert.fail).onKeyDown(space);
  next.onKeyDown(enter);
  next.onClick(keyboardClick);
  next.onKeyUp(enter);
  let canceled = 0;
  const release = () => next.onKeyUp({ key: ' ', preventDefault: () => { canceled++; } });
  release();
  assert.equal(canceled, 1);
  next.onKeyDown(space);
  next.onKeyDown(enter);
  next.onBlur();
  release();
  assert.equal(canceled, 2);
  assert.equal(press.enterPressSeq, undefined);
  next.onClick(keyboardClick);
  assert.equal(calls, 2);
});

test('a task action pauses the notice and disables Undo without removing focus or blocking dismissal', () => {
  const render = (taskLocked: boolean) => renderToStaticMarkup(createElement(SidebarUndoNotice, {
    notice: { seq: 1, taskId: 'a', projectId: 'p', title: 'Task', restore: null },
    taskLocked, onUndo: () => assert.fail(), onDismiss: () => assert.fail(),
  }));
  const locked = render(true);
  assert.match(locked, /data-paused="true"/);
  assert.match(locked, /class="sidebar-undo-button"[^>]*aria-disabled="true"[^>]*aria-busy="true"/);
  assert.doesNotMatch(locked, / disabled|sidebar-undo-dismiss"[^>]*aria-disabled/);
  assert.doesNotMatch(render(false), /data-paused|aria-disabled|aria-busy/);
});

test('pending Undo ignores activation and presses held through a failed request', () => {
  const pressed: UndoButtonPress = {};
  const busy = undoButtonHandlers(pressed, null, assert.fail);
  let calls = 0;
  const retry = undoButtonHandlers(pressed, 1, () => calls++);
  busy.onClick(keyboardClick);
  busy.onClick(mouseClick);
  busy.onPointerDown(mouseDown);
  retry.onClick(mouseClick);
  busy.onKeyDown({ key: ' ', repeat: false, preventDefault: assert.fail });
  let canceled = false;
  retry.onKeyUp({ key: ' ', preventDefault: () => { canceled = true; } });
  assert.ok(canceled);
  assert.equal(calls, 0);
  retry.onClick(keyboardClick);
  assert.equal(calls, 1);
});

test('Undo notice clears canceled presses and accepts clicks without a press', () => {
  const pressed: UndoButtonPress = {};
  const first = undoButtonHandlers(pressed, 1, assert.fail);
  let clicks = 0;
  const next = undoButtonHandlers(pressed, 2, () => clicks++);
  first.onPointerDown(mouseDown);
  finishUndoPointer(pressed, { type: 'pointercancel', pointerId: 1 }, () => assert.fail());
  assert.equal(pressed.pointerPressSeq, undefined);
  next.onClick(keyboardClick);
  first.onPointerDown(mouseDown);
  finishUndoPointer(pressed, { type: 'pointerup', pointerId: 1 }, clear => clear());
  assert.equal(pressed.pointerPressSeq, undefined);
  first.onKeyDown({ key: ' ', repeat: false, preventDefault: assert.fail });
  first.onBlur();
  next.onClick(keyboardClick);
  first.onKeyDown({ key: ' ', repeat: false, preventDefault: assert.fail });
  let canceled = false;
  next.onKeyUp({ key: ' ', preventDefault: () => { canceled = true; } });
  assert.ok(canceled);
  next.onClick(keyboardClick);
  assert.equal(clicks, 3);
});

for (const action of ['Archive', 'Undo'] as const) {
  test(`delayed ${action} cannot override explicit archive navigation or exempt shifted rows`, () => {
    const origin = { navSeq: 4, archiveSeq: 1, projectId: 'paper', selected: 'a', page: 'manuscript' as const };
    const archived = action === 'Archive';
    const start = archived ? origin : afterArchive(origin);
    const current = { ...start, archiveSeq: start.archiveSeq + 1 };
    assert.ok(!sameNavigation(start, current));
    assert.ok(!sameNavigation(start, { ...current, archiveSeq: current.archiveSeq + 1 }), 'switching back is still navigation');
    const mutations = new PendingSidebarMutations();
    const taskId = archived ? 'b' : 'a';
    mutations.register({ taskId, archived, archiveSeq: start.archiveSeq });
    const saved = { tasks: sidebarSnapshot.tasks.map(task => task.id === taskId ? { ...task, archivedAt: 42 } : task) };
    const matches: string[] = [];
    const ids = mutations.consume(archived ? sidebarSnapshot : saved, archived ? saved : sidebarSnapshot, current.archiveSeq,
      (id, fresh) => { if (!fresh) matches.push(id); });
    assert.deepEqual(matches, [taskId]);
    assert.equal(ids.size, 0);
    const guard = new SidebarShiftGuard();
    guard.reconcile(orderedRows(archived ? 'cd' : 'acd'));
    assert.ok(guard.reconcile(orderedRows(archived ? 'bcd' : 'cd'), undefined, ids));
    assert.ok(guard.isRowGuarded('c'));
  });
}

test('Undo accepts only the automatic deselection on the original workspace page', () => {
  for (const page of ['manuscript', 'library', 'git'] as const) {
    const origin = { navSeq: 10, archiveSeq: 0, projectId: 'paper', selected: 'a', page };
    const expected = afterArchive(origin);
    const cleared = { ...origin, navSeq: 11, selected: '' };
    assert.ok(sameNavigation(expected, cleared));
    assert.ok(!sameNavigation(expected, { ...cleared, selected: 'b' }));
    assert.ok(!sameNavigation(expected, { ...cleared, projectId: 'elsewhere' }));
    assert.ok(!sameNavigation(expected, { ...cleared, page: page === 'library' ? 'git' : 'library' }));
    assert.ok(!sameNavigation(expected, { ...cleared, navSeq: 13 }), 'leaving and returning counts as navigation');
  }
});

test('bulk and row menu identity changes with the list even when its selected task survives', () => {
  const archived = taskMenuKey('paper', true);
  assert.equal(archived, taskMenuKey('paper', true));
  assert.notEqual(archived, taskMenuKey('paper', false));
  assert.notEqual(archived, taskMenuKey('other', true));
});

test('task list recovers focus from closed menus and removed rows without overriding new focus', () => {
  const body = {} as HTMLElement;
  let open = true;
  const menu = { matches: (selector: string) => selector === ':popover-open' && open };
  const item = { isConnected: true, matches: () => false, closest: () => menu } as unknown as HTMLElement;
  const doc = { body, activeElement: item };
  assert.equal(lostTaskListFocus(item, doc), false);
  open = false;
  assert.equal(lostTaskListFocus(item, doc), true);
  doc.activeElement = body;
  assert.equal(lostTaskListFocus(item, doc), true);
  const removed = { isConnected: false } as HTMLElement;
  assert.equal(lostTaskListFocus(removed, doc), true);
  doc.activeElement = {} as HTMLElement;
  assert.equal(lostTaskListFocus(item, doc), false);
  assert.equal(lostTaskListFocus(removed, doc), false);
});

test('Undo rechecks current focus and navigation when its animation frame runs', () => {
  const expected = { navSeq: 12, archiveSeq: 0, projectId: 'paper', selected: 'a', page: 'library' as const };
  const body = {} as HTMLElement;
  const doc = { body, activeElement: body };
  const frame = () => canRestoreUndoFocus(expected, expected, doc);
  assert.equal(frame(), true);
  doc.activeElement = { isConnected: false } as HTMLElement;
  assert.equal(frame(), true, 'the archived task was removed');
  doc.activeElement = { isConnected: true, matches: (selector: string) => selector === ':disabled' } as unknown as HTMLElement;
  assert.equal(frame(), true, 'list actions became disabled');
  doc.activeElement = { isConnected: true, matches: () => false } as unknown as HTMLElement;
  assert.equal(frame(), false, 'Search claimed focus after the notice disappeared');
  doc.activeElement = body;
  assert.equal(canRestoreUndoFocus(expected, { ...expected, navSeq: 14 }, doc), false);
});

test('disjoint sidebar swaps preserve the first bands and expire independently', () => {
  let now = 0;
  const guard = new SidebarShiftGuard({ now: () => now });
  guard.reconcile(orderedRows('abcde'));
  guard.reconcile(orderedRows('bacde'));
  now = 150;
  guard.reconcile(orderedRows('baced'));
  now = 250;
  assert.ok(guard.shouldBlockPointer(20));
  assert.ok(guard.isRowGuarded('b'));
  assert.ok(guard.shouldBlockPointer(185));
  assert.equal(guard.shouldBlockPointer(130, 'c'), false);
  now = 500;
  assert.equal(guard.shouldBlockPointer(20, 'b'), false);
  assert.ok(guard.shouldBlockPointer(185));
  assert.ok(guard.isRowGuarded('e'));
  now = 650;
  assert.equal(guard.shouldBlockPointer(185, 'e'), false);
});

for (const partial of [true, false]) {
  test(`conflicting ${partial ? 'partial' : 'full'} replies resync and publish the finished chat in either delivery order`, async () => {
    for (const finalRequestedFirst of [false, true]) {
      for (const finalDeliveredFirst of [false, true]) {
        const store = new TimelineCacheStore();
        const initial = makeItem('a', 'first', 'Draft');
        const interim = makeItem('a', 'reply', 'Interim', 2);
        const final = makeItem('a', 'reply', 'Final', 2);
        store.applyResponse('a', store.prepareRequest('a'), { revision: '1', items: [initial] });
        const snapshots: TimelineItem[][] = [];
        const unsubscribe = store.subscribe('a', items => snapshots.push(items));
        const reads: (string | undefined)[] = [];
        const start = (item: TimelineItem) => {
          const response = gate();
          const done = store.read('a', new AbortController().signal, async since => {
            reads.push(since);
            if (!since) return { revision: '3', items: [initial, final] };
            await response.promise;
            return { revision: item === final ? '3' : '2', partial, items: partial ? [item] : [initial, item] };
          }, () => 'b');
          return async () => { response.release(); await done; };
        };
        const requests = (finalRequestedFirst ? [final, interim] : [interim, final]).map(start);
        if (finalRequestedFirst !== finalDeliveredFirst) requests.reverse();
        await requests[0]();
        assert.deepEqual(snapshots.at(-1), [initial, finalDeliveredFirst ? final : interim]);
        await requests[1]();
        assert.deepEqual(reads, ['1', '1', undefined]);
        assert.equal(store.getRevision('a'), '3');
        if (finalDeliveredFirst) assert.ok(snapshots.slice(1).every(items => items[1] === final));
        assert.deepEqual(snapshots.at(-1), [initial, final]);
        unsubscribe();
      }
    }
  });
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

for (const failRecovery of [false, true]) {
  test(`leaving the row preserves a mounted chat’s conflict recovery${failRecovery ? ' after a 503' : ''}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const store = new TimelineCacheStore();
    const first = makeItem('a', 'first', 'Draft');
    const final = makeItem('a', 'reply', 'Final', 2);
    store.applyResponse('a', store.prepareRequest('a'), { revision: '1', items: [first] });
    const snapshots: TimelineItem[][] = [];
    const errors: string[] = [];
    const retries: Promise<unknown>[] = [];
    const unsubscribe = store.subscribe('a', items => snapshots.push(items), {
      onError: message => errors.push(message),
      retry: () => retries.push(store.read('a', new AbortController().signal, async since => {
        assert.equal(since, undefined, 'the interim revision is not an authoritative baseline');
        return { revision: '3', items: [first, final] };
      }, () => 'b')),
    });
    const chat = store.prepareRequest('a');
    const hover = gate(), recovery = gate(), started = gate();
    let recoverySignal: AbortSignal | undefined;
    const prefetcher = new TaskPrefetcher({
      canPrefetch: () => true,
      loadTimeline: async (id, signal) => {
        const result = await store.read(id, signal, async (since, requestSignal) => {
          if (since) {
            await hover.promise;
            return { revision: '3', partial: true, items: [final] };
          }
          recoverySignal = requestSignal;
          started.release();
          await recovery.promise;
          if (failRecovery) throw new Error('503');
          return { revision: '3', items: [first, final] };
        }, () => 'b');
        return result.status === 'applied' ? result.items : null;
      },
    });
    prefetcher.onPointerEnter('a');
    t.mock.timers.tick(PREFETCH_HOVER_DELAY_MS);
    const done = prefetcher.getInFlight('a');
    assert.ok(done);
    store.applyResponse('a', chat, { revision: '2', partial: true, items: [{ ...final, text: 'Interim' }] });
    hover.release();
    await started.promise;
    prefetcher.onPointerLeave('a');
    t.mock.timers.tick(1650);
    assert.equal(prefetcher.isInFlight('a'), false);
    assert.equal(recoverySignal?.aborted, false);
    recovery.release();
    await done;
    assert.equal(store.needsResync('a'), failRecovery);
    assert.deepEqual(errors, failRecovery ? ['503'] : []);
    store.retryFailedResyncs();
    store.retryFailedResyncs();
    await Promise.all(retries);
    store.retryFailedResyncs();
    assert.equal(retries.length, failRecovery ? 1 : 0);
    assert.equal(store.needsResync('a'), false);
    assert.deepEqual(snapshots.at(-1), [first, final]);
    unsubscribe();
  });
}

test('deleting a task cancels recovery after concurrent cold snapshots disagree', async () => {
  const store = new TimelineCacheStore();
  const first = store.prepareRequest('a');
  const recovery = gate(), started = gate();
  let recoverySignal: AbortSignal | undefined;
  const read = store.read('a', new AbortController().signal, async (_, signal) => {
    if (!store.has('a')) {
      store.applyResponse('a', first, { revision: 'boot-a:3', items: [] });
      return { revision: 'boot-b:2', items: [] };
    }
    recoverySignal = signal;
    started.release();
    await recovery.promise;
    return { revision: 'boot-a:4', items: [] };
  }, () => 'b');
  await started.promise;
  store.delete('a');
  assert.equal(recoverySignal?.aborted, true);
  recovery.release();
  assert.equal((await read).status, 'obsolete');
  assert.equal(store.has('a'), false);
});

test('timeline bookkeeping retires after 5,000 evictions and deletions, including cancelled reads', async () => {
  const store = new TimelineCacheStore(8);
  const pending = store.prepareRequest('removed');
  store.delete('removed');
  for (let n = 0; n < 5000; n++) {
    const id = String(n);
    store.applyResponse(id, store.prepareRequest(id), { items: [], revision: id });
    if (n % 2) store.delete(id);
    assert.ok(store['requests'].size <= 9, 'only cached tasks and the pending read survive');
  }
  for (const id of store.keys()) store.delete(id);
  assert.equal(store['requests'].size, 1);
  const replacement = store.prepareRequest('removed');
  assert.notEqual(replacement.generation, pending.generation);
  assert.equal(store.applyResponse('removed', pending, { items: [] }).status, 'obsolete');
  assert.equal(store.applyResponse('removed', replacement, { items: [] }).status, 'applied');
  store.delete('removed');
  assert.equal(store['requests'].size, 0);
  const controller = new AbortController();
  await store.read('abort', controller.signal, async () => {
    controller.abort();
    return { items: [] };
  }, () => undefined);
  await assert.rejects(store.read('error', new AbortController().signal, async () => { throw new Error('offline'); }, () => undefined), /offline/);
  assert.equal(store['requests'].size, 0);
});

test('note mutation invalidation bypasses a completed prefetch and detaches pending foreground and hover reads', async () => {
  for (const mode of ['completed', 'foreground', 'hover']) {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const signals: AbortSignal[] = [];
    const cache = new NoteResultsCache(async (_id, signal) => {
      signals.push(signal);
      if (signals.length === 1) await gate; // Simulate a transport that ignores abort.
      return { notes: [] };
    });
    const before = cache.read('a', 'same', mode === 'foreground' ? undefined : new AbortController().signal);
    if (mode === 'completed') { release(); await before; }
    cache.invalidateNoteResults('a');
    if (mode !== 'completed') assert.ok(signals[0].aborted);
    const after = cache.read('a', 'same');
    assert.equal(signals.length, 2);
    assert.notEqual(after, before);
    const updated = await after;
    release();
    assert.notEqual(await before, updated);
    await cache.read('a', 'same');
    assert.equal(signals.length, 3, 'a late result cannot repopulate the cache');
  }
});

test('Return invalidates the current note providers after selection, even with a pending foreground read', async () => {
  for (const pending of [false, true]) {
    const before = gate();
    const signals: AbortSignal[] = [];
    const cache = new NoteResultsCache(async (_id, signal) => {
      signals.push(signal);
      const returned = signals.length > 1;
      if (!returned && pending) await before.promise;
      return { notes: [{ returned } as NoteResult] };
    });
    const unmount = cache.subscribe('a', () => assert.fail('unmounted secondary provider'));
    unmount();
    const stale = cache.read('a', 'same');
    if (!pending) await stale;
    const reads: Promise<{ notes: NoteResult[] }>[] = [];
    const unsubscribe = ['primary', 'other'].map(() => cache.subscribe('a', () => {
      reads.push(cache.read('a', 'same'));
    }));
    cache.subscribe('b', () => assert.fail('unrelated task'));
    cache.invalidateNoteResults('a');
    assert.equal(signals[0].aborted, pending);
    assert.equal(reads.length, 2);
    assert.equal(signals.length, 2, 'providers share the post-mutation request');
    for (const read of reads) assert.equal((await read).notes[0].returned, true);
    before.release();
    assert.equal((await stale).notes[0].returned, false);
    for (const stop of unsubscribe) stop();
    cache.invalidateNoteResults('a');
    assert.equal(reads.length, 2);
  }
});

test('a transferred Return stays pending, then confirmed across a delayed 503 and a stale pre-mutation GET', async () => {
  const original = { key: 'item:0', note: { id: 'note' }, returned: false } as NoteResult;
  const confirmed = { ...original, returned: true, undoReturnAt: 42 };
  const before = gate(), after = gate();
  let reads = 0;
  const cache = new NoteResultsCache(async () => {
    if (++reads === 1) { await before.promise; return { notes: [original] }; }
    if (reads === 2) { await after.promise; throw new Error('503'); }
    return { notes: [confirmed] };
  });
  const secondary = cache.subscribe('a', () => assert.fail('unmounted provider'));
  const finish = cache.beginReturn('a', original);
  assert.ok(finish);
  secondary();
  const stale = cache.read('a', 'unchanged');
  const updates: { note: NoteResult; pending: boolean }[] = [];
  const requests: Promise<{ notes: NoteResult[] }>[] = [];
  const reload = () => requests.push(cache.read('a', 'unchanged'));
  const primary = cache.subscribe('a', reload, update => updates.push(update));
  cache.subscribe('b', () => assert.fail('unrelated task'), () => assert.fail('unrelated note'));
  assert.deepEqual(updates, [{ note: original, pending: true }]);
  assert.equal(cache.hasPendingReturns(), true);
  assert.equal(cache.beginReturn('a', original), undefined);
  finish({ returned: true, undoReturnAt: 42 });
  assert.equal(cache.hasPendingReturns(), false);
  assert.deepEqual(updates.at(-1), { note: confirmed, pending: false });
  assert.equal(cache.beginReturn('a', original), undefined, 'a stale control cannot return twice');
  cache.retryFailedRevalidations();
  assert.equal(requests.length, 1);
  before.release();
  await stale;
  after.release();
  await assert.rejects(requests[0], /503/);
  primary();
  const transferred = cache.subscribe('a', reload, update => updates.push(update));
  assert.deepEqual(updates[2], { note: confirmed, pending: false });
  cache.retryFailedRevalidations();
  assert.deepEqual(await requests[1], { notes: [confirmed] });
  cache.retryFailedRevalidations();
  assert.equal(reads, 3);
  transferred();
  cache.subscribe('a', reload, () => assert.fail('revalidated receipts must retire'));
});

test('a failed Return follows the selected chat and clears on retry, success or task deletion', async () => {
  const note = { key: 'item:0', note: { id: 'note' }, returned: false } as NoteResult;
  const cache = new NoteResultsCache(async () => ({ notes: [note] }));
  const updates: unknown[] = [];
  const secondary = cache.subscribe('a', () => assert.fail('unmounted provider'));
  const finish = cache.beginReturn('a', note)!;
  secondary();
  const primary = cache.subscribe('a', () => assert.fail('a failed POST needs no revalidation'), update => updates.push(update));
  cache.subscribe('b', () => assert.fail('unrelated task'), () => assert.fail('unrelated note'));
  finish(undefined, 'Retry the return.');
  assert.equal(cache.hasPendingReturns(), false);
  const failed = { note, pending: false, error: 'Retry the return.' };
  assert.deepEqual(updates, [{ note, pending: true }, failed]);
  cache.retryFailedRevalidations();
  await cache.read('a', 'unchanged');
  primary();
  const subscribe = () => cache.subscribe('a', () => {}, update => updates.push(update));
  subscribe();
  assert.deepEqual(updates[2], failed);
  const retry = cache.beginReturn('a', note)!;
  assert.deepEqual(updates.at(-1), { note, pending: true });
  retry({ returned: true, undoReturnAt: 42 });
  const returned = { ...note, returned: true, undoReturnAt: 42 };
  assert.deepEqual(updates.at(-1), { note: returned, pending: false });
  cache.beginReturn('a', returned)!(undefined, 'Retry undo.');
  assert.deepEqual(updates.at(-1), { note: returned, pending: false, error: 'Retry undo.' });
  cache.delete('a');
  const count = updates.length;
  subscribe();
  assert.equal(updates.length, count);
});

for (const getFirst of [true, false]) {
  test(`another session confirms Return ${getFirst ? 'before' : 'after'} a failed POST and allows Undo`, async () => {
    const note = { key: 'item:0', note: { id: 'note' }, returned: false } as NoteResult;
    const returned = { ...note, returned: true, undoReturnAt: 42 };
    const cache = new NoteResultsCache(async () => ({ notes: [returned] }));
    const updates: unknown[] = [];
    const finish = cache.beginReturn('a', note)!;
    cache.subscribe('a', () => assert.fail('already revalidated'), update => updates.push({ ...update }));
    const fresh = cache.read('a', 'fresh');
    if (getFirst) await fresh;
    assert.equal(cache.hasPendingReturns(), true);
    finish(undefined, 'Retry the return.');
    assert.equal(cache.hasPendingReturns(), false);
    await fresh;
    assert.deepEqual(updates, [
      { note, pending: true },
      ...getFirst ? [] : [{ note, pending: false, error: 'Retry the return.' }],
      { note: returned, pending: false },
    ]);
    cache.retryFailedRevalidations();
    assert.ok(cache.beginReturn('a', returned));
  });
}

test('a late hover cannot replace a claimed read or evict a fresher completed prefetch', async () => {
  const hold = gate();
  const calls: AbortSignal[] = [];
  const cache = new NoteResultsCache(async (_id, signal) => {
    calls.push(signal);
    await hold.promise;
    return { notes: [] };
  });
  const hover = new AbortController();
  const fresh = cache.read('a', 'new', hover.signal);
  assert.equal(cache.read('a', 'new'), fresh);
  hover.abort();
  const late = cache.read('a', 'old', new AbortController().signal);
  assert.equal(cache.read('a', 'new'), fresh);
  assert.equal(calls[0].aborted, false);
  hold.release();
  await Promise.all([fresh, late]);
  const completed = await cache.read('b', 'new', new AbortController().signal);
  await cache.read('b', 'old', new AbortController().signal);
  assert.equal(await cache.read('b', 'new'), completed);
  assert.equal(calls.length, 2);
});

for (const getFirst of [true, false]) {
  test(`delayed hover preserves Return confirmed ${getFirst ? 'before' : 'after'} a failed POST across selection`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const note = { key: 'item:0', note: { id: 'note' }, returned: false } as NoteResult;
    const returned = { ...note, returned: true, undoReturnAt: 42 };
    const items: TimelineItem[] = [{
      id: 'item', taskId: 'a', type: 'user', text: 'Review', createdAt: 1, meta: { notes: [note.note] },
    }];
    const timeline = gate(), selection = gate(), foreground = gate();
    const calls: boolean[] = [];
    const cache = new NoteResultsCache(async (_id, _signal, background) => {
      calls.push(background);
      const first = calls.length === 1;
      await (first ? selection : foreground).promise;
      return { notes: [first ? note : returned] };
    });
    const prefetcher = new TaskPrefetcher({
      canPrefetch: () => true,
      loadTimeline: async () => { await timeline.promise; return items; },
      loadNoteResults: async (id, rows, meta, signal) => {
        await cache.read(id, noteResultsCacheKey(rows, meta), signal);
      },
    });
    const finish = cache.beginReturn('a', note)!;
    const meta = { updatedAt: 1 };
    prefetcher.onPointerEnter('a', meta);
    t.mock.timers.tick(PREFETCH_HOVER_DELAY_MS);
    const delayed = prefetcher.getInFlight('a');
    assert.ok(delayed);
    prefetcher.onTaskSelected('a', meta);
    const updates: { note: NoteResult; pending: boolean; error?: string }[] = [];
    cache.subscribe('a', () => {}, update => updates.push({ ...update }));
    const stale = cache.read('a', noteResultsCacheKey(items, meta));
    const fresh = cache.read('a', noteResultsCacheKey(items, { updatedAt: 2 }));
    timeline.release();
    await delayed;
    if (!getFirst) finish(undefined, 'Retry the return.');
    foreground.release();
    await fresh;
    // Even a superseded transport that ignores abort cannot undo confirmation.
    selection.release();
    await stale;
    if (getFirst) finish(undefined, 'Retry the return.');
    assert.deepEqual(updates.at(-1), { note: returned, pending: false });
    assert.deepEqual(calls, [false, false]);
    const undo = cache.beginReturn('a', updates.at(-1)!.note);
    assert.ok(undo);
    assert.equal(updates.at(-1)!.note.undoReturnAt, 42);
    undo({ returned: false });
  });
}

test('a failed Undo preserves the last receipt and deleting a task retires outstanding Returns', () => {
  const cache = new NoteResultsCache(async () => ({ notes: [] }));
  const note = { key: 'item:0', note: { id: 'note' }, returned: false } as NoteResult;
  const returned = { ...note, returned: true, undoReturnAt: 42 };
  cache.beginReturn('a', note)!({ returned: true, undoReturnAt: 42 });
  cache.beginReturn('a', returned)!();
  const updates: unknown[] = [];
  cache.subscribe('a', () => {}, update => updates.push(update));
  assert.deepEqual(updates, [{ note: returned, pending: false }]);
  const finish = cache.beginReturn('a', returned)!;
  cache.delete('a');
  finish({ returned: false });
  assert.equal(cache.hasPendingReturns(), false);
  assert.equal(updates.length, 2);
});
