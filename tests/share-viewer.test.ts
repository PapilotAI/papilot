import assert from 'node:assert/strict';
import test from 'node:test';
import { SHARE_LIMITS, type ShareGuestComment, type ShareGuestCommentCreate } from '../src/share-contract.ts';
import {
  bodyTooLong,
  characterCount,
  commentToAnnotation,
  normalizeBody,
  normalizeDisplayName,
  normalizeQuote,
  normalizeRect,
  normalizeRects,
} from '../src/web/share/comment-model.ts';
import {
  ShareStore,
  addComment,
  deleteIntent,
  editIntent,
  markCreateSent,
  confirmedKey,
  deletedKey,
  mergeServerAndOutbox,
  knownParticipantKey,
  nextRequest,
  participantStorageKey,
  queueEntryKey,
  resetStorageProbeForTests,
  retryEntry,
  settleConflict,
  settleFailed,
  settleSaved,
  superseded,
  type Outbox,
  type OutboxEntry,
  type QueuedEntry,
} from '../src/web/share/storage.ts';
import { parseShareLinkInput, readTokenFromHash } from '../src/web/share/token.ts';

test('token parsing reads fragments and pasted links locally', () => {
  const token = 'Xk3_aB9cD0eF1gH2iJ3kL4';
  assert.equal(readTokenFromHash(`#${token}`), token);
  assert.equal(readTokenFromHash(''), null);
  assert.equal(readTokenFromHash('#bad token!'), null);
  assert.equal(parseShareLinkInput(`https://papilot.ai/s/#${token}`), token);
  assert.equal(parseShareLinkInput(`https://share.papilot.ai/s/#${token}`), token);
  assert.equal(parseShareLinkInput(`  #${token}  `), token);
  assert.equal(parseShareLinkInput(token), token);
  assert.equal(parseShareLinkInput('https://papilot.ai/s/'), null);
  assert.equal(parseShareLinkInput('not a link'), null);
});

const payload: ShareGuestCommentCreate = {
  snapshotId: 'snp_1',
  kind: null,
  page: 0,
  rect: [0.1, 0.2, 0.5, 0.25],
  rects: [[0.1, 0.2, 0.5, 0.25]],
  quote: 'Original passage',
  body: 'First draft',
};

function serverComment(clientId: string, revision: number, body: string, extra: Partial<ShareGuestComment> = {}): ShareGuestComment {
  return {
    commentId: `cmt_${clientId}`,
    clientId,
    snapshotId: 'snp_1',
    kind: null,
    page: 0,
    rect: [0.1, 0.1, 0.4, 0.2],
    rects: [[0.1, 0.1, 0.4, 0.2]],
    quote: 'Alpha',
    body,
    revision,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...extra,
  };
}

const sent = (entry: OutboxEntry) => markCreateSent(entry)!;
const edit = editIntent;
// A 409 for the request the entry sends now.
const conflict = (entry: OutboxEntry | undefined, current: ShareGuestComment) => settleConflict(entry, nextRequest(entry!)!, current, 'Could not save');

test('a comment that never reached the server changes and cancels locally', () => {
  let entry: OutboxEntry | null = addComment('cli-1', payload, '2026-01-01T00:00:00Z');
  assert.deepEqual(nextRequest(entry), { op: 'create', payload });

  // Editing an unsent create rewrites its payload; there is still no baseRevision.
  entry = edit(entry, 'cli-1', 'Revised draft', 0);
  assert.deepEqual(nextRequest(entry), { op: 'create', payload: { ...payload, body: 'Revised draft' } });

  // Deleting it needs no request at all.
  assert.equal(deleteIntent(entry, 'cli-1', 0), null);
});

test('deleting while a create is in flight sends the delete with the confirmed revision', () => {
  const inFlight = sent(addComment('cli-1', payload));
  const request = nextRequest(inFlight);
  assert.equal(request?.op, 'create');

  const deleting = deleteIntent(inFlight, 'cli-1', 0);
  assert.ok(deleting, 'a create that may have landed is not cancelled locally');
  // While the create is unanswered, the next request is still the identical create.
  assert.deepEqual(nextRequest(deleting), request);

  const settled = settleSaved(deleting, serverComment('cli-1', 1, payload.body));
  assert.ok(settled, 'the delete survives the create succeeding');
  assert.deepEqual(nextRequest(settled), { op: 'delete', revision: 1 });
});

test('deleting while an edit is in flight sends the delete after it', () => {
  const editing = edit(undefined, 'cli-2', 'Edit A', 3);
  assert.deepEqual(nextRequest(editing), { op: 'edit', body: 'Edit A', baseRevision: 3 });
  const deleting = deleteIntent(editing, 'cli-2', 3);
  const settled = settleSaved(deleting!, serverComment('cli-2', 4, 'Edit A'));
  assert.deepEqual(nextRequest(settled!), { op: 'delete', revision: 4 });
});

test('editing while a save is in flight sends the newer text next', () => {
  // A sent create is frozen: the retry must be identical, the new text follows as an edit.
  const creating = sent(addComment('cli-1', payload));
  const edited = edit(creating, 'cli-1', 'Second thought', 0);
  assert.deepEqual(nextRequest(edited), { op: 'create', payload });
  const afterCreate = settleSaved(edited, serverComment('cli-1', 1, payload.body));
  assert.deepEqual(nextRequest(afterCreate!), { op: 'edit', body: 'Second thought', baseRevision: 1 });
  assert.equal(settleSaved(afterCreate!, serverComment('cli-1', 2, 'Second thought')), null);

  const editing = edit(undefined, 'cli-2', 'Edit A', 3);
  const newer = edit(editing, 'cli-2', 'Edit B', 3);
  const afterEdit = settleSaved(newer, serverComment('cli-2', 4, 'Edit A'));
  assert.deepEqual(nextRequest(afterEdit!), { op: 'edit', body: 'Edit B', baseRevision: 4 });
  // Edits made offline keep building on the confirmed revision.
  assert.deepEqual(nextRequest(edit(editing, 'cli-2', 'Edit C', 99)), { op: 'edit', body: 'Edit C', baseRevision: 3 });
});

test('a 409 rebases the latest intent onto the newer revision and sends it again', () => {
  const first = edit(undefined, 'cli-1', 'First edit', 3);
  const second = edit(first, 'cli-1', 'Second edit', 3);
  // Revision 5 is the reviewer's own save from another tab of this browser.
  const rebased = conflict(second, serverComment('cli-1', 5, 'Saved in another tab'))!;
  assert.equal(rebased.revision, 5);
  assert.deepEqual(rebased.intent, { op: 'save', body: 'Second edit' }, 'the intent is kept');
  assert.equal(rebased.error, undefined);
  assert.deepEqual(nextRequest(rebased), { op: 'edit', body: 'Second edit', baseRevision: 5 }, 'sent again without asking');
  assert.equal(settleSaved(rebased, serverComment('cli-1', 6, 'Second edit')), null);

  // A create that meets an existing comment is rebased the same way, then sends its latest text as an edit.
  const creating = edit(sent(addComment('cli-2', payload)), 'cli-2', 'Later text', 0);
  const created = conflict(creating, serverComment('cli-2', 2, 'Saved in another tab'))!;
  assert.equal(created.create, undefined);
  assert.deepEqual(nextRequest(created), { op: 'edit', body: 'Later text', baseRevision: 2 });
});

test('an intent the server already has settles a 409 as done', () => {
  const editing = edit(undefined, 'cli-1', 'Same text', 3);
  assert.equal(conflict(editing, serverComment('cli-1', 4, 'Same text')), null);
  assert.equal(conflict(sent(addComment('cli-2', payload)), serverComment('cli-2', 1, payload.body)), null);
});

test('a delete that meets a newer revision is resent on it', () => {
  const deleting = deleteIntent(undefined, 'cli-1', 2)!;
  assert.deepEqual(nextRequest(deleting), { op: 'delete', revision: 2 });
  const rebased = conflict(deleting, serverComment('cli-1', 3, 'Edited in another tab'))!;
  assert.deepEqual(rebased.intent, { op: 'delete' });
  assert.deepEqual(nextRequest(rebased), { op: 'delete', revision: 3 });
});

test('deleting a comment whose create was just confirmed is sent, never dropped', () => {
  // The create settled (no entry left) before this view's list had the comment, so its revision reads 0.
  const deleting = deleteIntent(undefined, 'cli-1', 0)!;
  assert.deepEqual(nextRequest(deleting), { op: 'delete', revision: 1 });
  assert.deepEqual(deleting.create, undefined);
  // A 409 then rebases it onto the comment's real revision.
  assert.deepEqual(nextRequest(conflict(deleting, serverComment('cli-1', 2, 'Edited'))!), { op: 'delete', revision: 2 });
});

test('a 409 that is not newer than the request pauses the entry instead of repeating it', () => {
  // Stored revision 2, server at 1: resending would meet the same 409 forever.
  const editing = edit(undefined, 'cli-1', 'Mine', 2);
  const paused = conflict(editing, serverComment('cli-1', 1, 'Server'))!;
  assert.equal(paused.paused, true);
  assert.equal(paused.error, 'Could not save');
  assert.equal(paused.revision, 2);
  assert.equal(nextRequest(paused), null, 'nothing is sent until the reviewer retries');
  assert.deepEqual(nextRequest(retryEntry(paused)!), { op: 'edit', body: 'Mine', baseRevision: 2 });
  // The same holds for a delete, and for a 409 at the request's own revision.
  assert.equal(conflict(deleteIntent(undefined, 'cli-2', 3)!, serverComment('cli-2', 3, 'Server'))!.paused, true);

  // A late answer to an older request never pauses newer work.
  const atThree = settleSaved(edit(undefined, 'cli-3', 'Newer', 2), serverComment('cli-3', 3, 'Older'))!;
  const olderRequest = { op: 'edit', body: 'Older', baseRevision: 2 } as const;
  assert.equal(settleConflict(atThree, olderRequest, serverComment('cli-3', 2, 'Older'), 'Could not save'), atThree);
  assert.deepEqual(nextRequest(atThree), { op: 'edit', body: 'Newer', baseRevision: 3 });
});

test('the latest save wins over a tab whose view is stale', () => {
  // Tab A confirmed revision 2 and queued "A3" offline, while tab B still showed the comment as an unconfirmed create.
  const queued = edit(undefined, 'cli-1', 'A3', 2);
  // B saves later: its text replaces the queued intent on the same entry, sent on the confirmed revision.
  const fromB = edit(queued, 'cli-1', 'B', 0);
  assert.deepEqual(nextRequest(fromB), { op: 'edit', body: 'B', baseRevision: 2 });
  // Had A sent "A3" first (revision 3), B's save is rebased onto it and still wins.
  assert.deepEqual(nextRequest(conflict(fromB, serverComment('cli-1', 3, 'A3'))!), { op: 'edit', body: 'B', baseRevision: 3 });

  // B's storage notifications came late, so B found no entry and knows no revision: it sends on revision 1, which a 409 rebases.
  const blind = edit(undefined, 'cli-2', 'B', 0);
  assert.deepEqual(nextRequest(blind), { op: 'edit', body: 'B', baseRevision: 1 });
  assert.deepEqual(nextRequest(conflict(blind, serverComment('cli-2', 2, 'A2'))!), { op: 'edit', body: 'B', baseRevision: 2 });
});

test('a stale comment list costs one rebase, never a prompt', () => {
  // B's list still has revision 1 after A confirmed B's own edit as revision 2: B's next edit goes on 1.
  const next = edit(undefined, 'cli-1', 'Third thought', 1);
  const rebased = conflict(next, serverComment('cli-1', 2, 'Second thought'))!;
  assert.deepEqual(nextRequest(rebased), { op: 'edit', body: 'Third thought', baseRevision: 2 });
  assert.equal(settleSaved(rebased, serverComment('cli-1', 3, 'Third thought')), null);
});

test('failures keep the same request, and a refused create can change or cancel again', () => {
  const creating = sent(addComment('cli-1', payload));
  const offline = settleFailed(creating, { op: 'create', payload }, { error: 'Offline', paused: false, rejected: false })!;
  assert.equal(offline.error, 'Offline');
  assert.deepEqual(nextRequest(offline), { op: 'create', payload }, 'a retry resends the identical create');

  const stale = settleFailed(creating, { op: 'create', payload }, { error: 'Stale', paused: true, rejected: true })!;
  assert.equal(nextRequest(stale), null);
  assert.equal(stale.createSent, false);
  assert.equal(deleteIntent(stale, 'cli-1', 0), null, 'a refused create never existed, so deleting it is local');
  const edited = edit(stale, 'cli-1', 'Shorter', 0);
  assert.deepEqual(nextRequest(edited), { op: 'create', payload: { ...payload, body: 'Shorter' } }, 'editing unpauses it');
});

// One localStorage shared by every ShareStore (tab) in the callback; `refuse` makes it throw like a full storage.
function withStorage(run: (storage: { backing: Map<string, string>; refuse: (test: (value: string) => boolean) => void }) => void) {
  const backing = new Map<string, string>();
  let refused = (_value: string) => false;
  const localStorage = {
    get length() { return backing.size; },
    key: (index: number) => [...backing.keys()][index] ?? null,
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (refused(value)) throw new DOMException('Quota exceeded', 'QuotaExceededError');
      backing.set(key, value);
    },
    removeItem: (key: string) => { backing.delete(key); },
  };
  const globals = globalThis as { window?: unknown };
  const previousWindow = globals.window;
  globals.window = { localStorage };
  resetStorageProbeForTests();
  try {
    run({ backing, refuse: test => { refused = test; } });
  } finally {
    globals.window = previousWindow;
    resetStorageProbeForTests();
  }
}

const reviewer = { participantId: 'prt_1', participantToken: 'ptok_1', displayName: 'Ada' };
const at = (minute: number) => `2026-01-01T00:${String(minute).padStart(2, '0')}:00.000Z`;
const stored = (backing: Map<string, string>, key: string) => JSON.parse(backing.get(key)!) as QueuedEntry;
// A tab that holds its queue's lock: it writes its own queue.
function tab(shareId: string, queueId: string) {
  const store = new ShareStore(shareId, queueId);
  assert.equal(store.start(), true);
  return store;
}

test('each tab writes only its own queue, one key per comment, for the reviewer it was written for', () => withStorage(({ backing }) => {
  const tabA = new ShareStore('shr_1', 'qa');
  // Before it holds its queue's lock, a tab writes no queue entry.
  assert.equal(tabA.apply('cli-a', () => addComment('cli-a', payload), 'prt_1'), false);
  assert.equal(backing.size, 0);
  // A reviewer the server created is stored even then, as when a join lands while a page back from the
  // back/forward cache waits for its new lock.
  assert.equal(tabA.saveParticipant(reviewer, true), true);
  assert.deepEqual(JSON.parse(backing.get(participantStorageKey('shr_1'))!), reviewer);
  assert.deepEqual(JSON.parse(backing.get(knownParticipantKey('shr_1', 'prt_1'))!), reviewer);
  assert.equal(tabA.start(), true);

  assert.equal(tabA.apply('cli-a', () => addComment('cli-a', payload, at(1)), 'prt_1'), true);
  assert.equal(stored(backing, queueEntryKey('shr_1', 'qa', 'cli-a')).participantId, 'prt_1');
  const tabB = tab('shr_1', 'qb');
  assert.equal(tabB.participant?.participantId, 'prt_1', 'another tab finds the current reviewer');
  assert.deepEqual(tabB.adoptable(), ['qa']);
  assert.deepEqual(Object.keys(tabB.queue), [], 'tab A\'s queue is not tab B\'s');
  assert.deepEqual(Object.keys(tabB.visible()), ['cli-a'], 'but tab B shows its entries');

  // Tab B's edit of tab A's comment goes to tab B's own queue, never to tab A's key.
  const before = backing.get(queueEntryKey('shr_1', 'qa', 'cli-a'));
  assert.equal(tabB.apply('cli-a', entry => editIntent(entry, 'cli-a', 'From B', 0, at(2)), 'prt_1'), true);
  assert.equal(backing.get(queueEntryKey('shr_1', 'qa', 'cli-a')), before);
  const fromB = stored(backing, queueEntryKey('shr_1', 'qb', 'cli-a'));
  assert.equal(fromB.participantId, 'prt_1');
  assert.equal(fromB.createSent, true, 'tab A may have sent its create, so tab B never cancels or rewrites it');
  assert.deepEqual(nextRequest(fromB), { op: 'create', payload }, 'tab B sends the identical create, then its text');

  // Transitions for server answers build on the tab's own entry, never on a copy re-read from storage.
  backing.set(queueEntryKey('shr_1', 'qb', 'cli-a'), JSON.stringify({ ...fromB, intent: { op: 'save', body: 'Stray write' } }));
  const seen: Array<OutboxEntry | undefined> = [];
  tabB.apply('cli-a', entry => {
    seen.push(entry);
    return entry ?? null;
  });
  assert.deepEqual(seen[0]?.intent, { op: 'save', body: 'From B' });
  assert.equal(new ShareStore('shr_2', 'qc').participant, null, 'other shares are separate');
}));

test('a tab adopts a closed tab\'s queue, keeping each comment\'s newest intent', () => withStorage(({ backing }) => {
  const tabA = tab('shr_ad', 'qa');
  tabA.saveParticipant(reviewer, true);
  const tabB = tab('shr_ad', 'qb');
  tabB.apply('cli-2', () => editIntent(undefined, 'cli-2', 'B older', 4, at(2)), 'prt_1');
  tabA.apply('cli-1', () => addComment('cli-1', payload, at(1)), 'prt_1');
  tabA.apply('cli-2', () => editIntent(undefined, 'cli-2', 'A newer', 3, at(5)), 'prt_1');
  tabA.apply('cli-3', () => editIntent(undefined, 'cli-3', 'A older', 2, at(1)), 'prt_1');
  // Tab B's entry for this one is newer than tab A's.
  tabB.reload();
  tabB.apply('cli-3', () => editIntent(undefined, 'cli-3', 'B newer', 2, at(6)), 'prt_1');

  // Tab A closes: its lock frees, and tab B, granted it, moves A's queue into its own.
  assert.equal(tabB.adopt('qa'), true);
  assert.deepEqual([...backing.keys()].filter(key => key.includes(':qa:')), [], 'tab A\'s queue is gone from storage');
  assert.deepEqual(Object.keys(tabB.queue).sort(), ['cli-1', 'cli-2', 'cli-3']);
  assert.deepEqual(tabB.queue['cli-1'].intent, { op: 'save', body: payload.body });
  assert.deepEqual(tabB.queue['cli-1'].create, payload, 'an unsent create is still sent');
  assert.deepEqual(tabB.queue['cli-2'].intent, { op: 'save', body: 'A newer' }, 'the newer intent wins');
  assert.equal(tabB.queue['cli-2'].revision, 4, 'on the later confirmed revision');
  assert.deepEqual(tabB.queue['cli-3'].intent, { op: 'save', body: 'B newer' });
  assert.deepEqual(stored(backing, queueEntryKey('shr_ad', 'qb', 'cli-2')).intent, { op: 'save', body: 'A newer' });
  assert.deepEqual(tabB.adoptable(), []);
}));

test('a change builds on the newest intent queued in any tab, and each live tab sends only its own', () => withStorage(({ backing }) => {
  const tabA = tab('shr_new', 'qa');
  tabA.saveParticipant(reviewer, true);
  tabA.apply('cli-1', () => editIntent(undefined, 'cli-1', 'A first', 2, at(1)), 'prt_1');
  const tabB = tab('shr_new', 'qb');
  tabB.apply('cli-1', entry => editIntent(entry, 'cli-1', 'B later', 2, at(2)), 'prt_1');
  assert.equal(stored(backing, queueEntryKey('shr_new', 'qb', 'cli-1')).revision, 2, 'tab B builds on tab A\'s entry');

  // Each live tab keeps and sends its own intent; the server's latest save decides between them.
  tabA.reload();
  assert.deepEqual(tabA.queue['cli-1'].intent, { op: 'save', body: 'A first' });
  assert.deepEqual(tabA.visible()['cli-1'].intent, { op: 'save', body: 'B later' }, 'every tab shows the newest intent');

  // A reviewer's change is newer than the intent it builds on, even if this tab's clock is behind.
  tabB.apply('cli-1', entry => editIntent(entry, 'cli-1', 'B ahead', 2, at(30)), 'prt_1');
  tabA.reload();
  assert.equal(tabA.apply('cli-1', entry => editIntent(entry, 'cli-1', 'A newest', 2, at(10)), 'prt_1'), true);
  assert.equal(tabA.queue['cli-1'].updatedAt > at(30), true);
  tabB.reload();
  assert.deepEqual(tabB.visible()['cli-1'].intent, { op: 'save', body: 'A newest' });

  // Deleting a comment whose unsent create lives in another tab's queue is sent, never dropped locally.
  tabB.apply('cli-4', () => addComment('cli-4', payload, at(11)), 'prt_1');
  tabA.reload();
  assert.equal(tabA.apply('cli-4', entry => deleteIntent(entry, 'cli-4', 0), 'prt_1'), true);
  assert.deepEqual(tabA.queue['cli-4'].intent, { op: 'delete' });
  assert.deepEqual(nextRequest(tabA.queue['cli-4']), { op: 'create', payload }, 'the create first, then the delete');
  assert.equal(tabA.visible()['cli-4'].intent.op, 'delete', 'the comment shows as deleted');
}));

test('an entry is superseded only when its intent is not newer than the newest confirmed one', () => {
  const entry = editIntent(undefined, 'cli-1', 'Text', 2, at(5));
  assert.equal(superseded(entry, ''), false, 'nothing confirmed yet');
  assert.equal(superseded(entry, at(4)), false, 'a newer intent is kept');
  assert.equal(superseded(entry, at(5)), true, 'the confirmed intent itself is done');
  assert.equal(superseded(entry, at(6)), true, 'an older intent is dropped');
});

test('a confirmed save supersedes older entries in every tab: they are not shown, built on, adopted or kept', () => withStorage(({ backing }) => {
  const tabA = tab('shr_cf', 'qa');
  tabA.saveParticipant(reviewer, true);
  // Tab A's edit fails for now and stays queued.
  tabA.apply('cli-1', () => editIntent(undefined, 'cli-1', 'Older in A', 2, at(1)), 'prt_1');
  tabA.apply('cli-1', entry => settleFailed(entry, nextRequest(entry!)!, { error: 'Offline', paused: false, rejected: false }));
  // Tab B edits the same comment on top of A's entry, and the server confirms its text.
  const tabB = tab('shr_cf', 'qb');
  assert.equal(tabB.apply('cli-1', entry => editIntent(entry, 'cli-1', 'Final', 2, at(2)), 'prt_1'), true);
  assert.equal(tabB.apply('cli-1', entry => settleSaved(entry, serverComment('cli-1', 3, 'Final'))), true);
  assert.equal('cli-1' in tabB.queue, false, 'tab B\'s entry is done');
  assert.equal(backing.get(confirmedKey('shr_cf', 'cli-1')), at(2), 'every tab can read the confirmed intent time');
  assert.equal(tabB.visible()['cli-1'], undefined, 'tab A\'s older text is not shown over the confirmed save');
  assert.equal(tabB.latest('cli-1'), undefined, 'nor built on');

  // Tab A closes before retrying: tab B adopts its queue and drops the older entry instead of sending it.
  assert.equal(tabB.adopt('qa'), true);
  assert.deepEqual(Object.keys(tabB.queue), []);
  assert.deepEqual([...backing.keys()].filter(key => key.includes(':qa:')), [], 'its key is removed');

  // A change made after the confirmed one is kept, even with the clock behind it.
  assert.equal(tabB.apply('cli-1', entry => editIntent(entry, 'cli-1', 'After', 3, at(0)), 'prt_1'), true);
  assert.equal(tabB.queue['cli-1'].updatedAt > at(2), true);
  assert.equal(tabB.dropSuperseded(), true);
  assert.deepEqual(tabB.queue['cli-1'].intent, { op: 'save', body: 'After' });

  // A live tab drops its own superseded entry before sending it.
  const tabC = tab('shr_cf', 'qc');
  tabC.apply('cli-2', () => editIntent(undefined, 'cli-2', 'Older in C', 1, at(3)), 'prt_1');
  tabB.reload();
  tabB.apply('cli-2', entry => editIntent(entry, 'cli-2', 'Newer in B', 1, at(4)), 'prt_1');
  tabB.apply('cli-2', entry => settleSaved(entry, serverComment('cli-2', 2, 'Newer in B')));
  assert.equal(tabC.superseded(tabC.queue['cli-2']), true);
  assert.equal(tabC.visible()['cli-2'], undefined);
  assert.equal(tabC.dropSuperseded(), true);
  assert.equal(tabC.queue['cli-2'], undefined);
  assert.equal(backing.has(queueEntryKey('shr_cf', 'qc', 'cli-2')), false);

  // A late confirmation of an older intent never lowers the record.
  tabC.apply('cli-3', () => editIntent(undefined, 'cli-3', 'Sent from C', 1, at(5)), 'prt_1');
  tabB.reload();
  tabB.apply('cli-3', entry => editIntent(entry, 'cli-3', 'Saved from B', 1, at(6)), 'prt_1');
  tabB.apply('cli-3', entry => settleSaved(entry, serverComment('cli-3', 2, 'Saved from B')));
  tabC.apply('cli-3', entry => settleSaved(entry, serverComment('cli-3', 3, 'Sent from C')));
  assert.equal(backing.get(confirmedKey('shr_cf', 'cli-3')), at(6), 'only the newest confirmed time is kept');
}));

test('a deleted comment supersedes every entry for it in every tab, whatever its time', () => withStorage(({ backing }) => {
  const tabA = tab('shr_del', 'qa');
  tabA.saveParticipant(reviewer, true);
  // Tab A's edit is newer than tab B's delete, but the delete reached the server last.
  const tabB = tab('shr_del', 'qb');
  tabB.apply('cli-1', () => deleteIntent(undefined, 'cli-1', 1, at(1)), 'prt_1');
  tabA.apply('cli-1', () => editIntent(undefined, 'cli-1', 'Newer edit', 1, at(2)), 'prt_1');
  const sentByA = tabA.queue['cli-1'];
  assert.equal(tabB.gone('cli-1'), true);
  assert.equal('cli-1' in tabB.queue, false, 'tab B\'s entry is done');
  assert.equal(backing.has(deletedKey('shr_del', 'cli-1')), true, 'every tab can read that the comment is gone');
  assert.equal(tabA.deleted('cli-1'), true);
  assert.equal(tabA.superseded(sentByA), true, 'tab A\'s newer edit is superseded too, so its late answer is not shown');
  assert.equal(tabA.visible()['cli-1'], undefined);
  assert.equal(tabA.latest('cli-1'), undefined);
  assert.equal(tabA.dropSuperseded(), true);
  assert.equal(backing.has(queueEntryKey('shr_del', 'qa', 'cli-1')), false);

  // A late confirmation of the edit afterwards never clears the deletion.
  tabA.apply('cli-1', () => editIntent(undefined, 'cli-1', 'Late', 1, at(3)), 'prt_1');
  tabA.apply('cli-1', entry => settleSaved(entry, serverComment('cli-1', 2, 'Late')));
  assert.equal(tabA.deleted('cli-1'), true);
  assert.equal(new ShareStore('shr_del', 'qc').owns(deletedKey('shr_del', 'cli-1')), true, 'other tabs hear of it through storage events');
}));

test('a comment any tab saw deleted is left out of every comment list, whatever the server listed', () => withStorage(() => {
  const tabA = tab('shr_list', 'qa');
  const tabB = tab('shr_list', 'qb');
  const listed = [serverComment('cli-1', 1, 'Kept'), serverComment('cli-2', 1, 'Deleted in tab B')];
  assert.equal(tabA.withoutDeleted(listed), listed, 'a list without deleted comments is kept as it is');
  assert.equal(tabB.gone('cli-2'), true);
  assert.deepEqual(tabA.withoutDeleted(listed).map(comment => comment.clientId), ['cli-1'], 'a list that predates the deletion does not show it');
  assert.deepEqual(new ShareStore('shr_list', 'qc').withoutDeleted(listed).map(comment => comment.clientId), ['cli-1'], 'a read-only tab leaves it out too');
  assert.equal(new ShareStore('shr_other', 'qd').withoutDeleted(listed).length, 2, 'other shares are separate');
}));

test('a tab the browser gives no Web Lock never writes, but shows what is stored', () => withStorage(({ backing }) => {
  const tabA = tab('shr_nl', 'qa');
  tabA.saveParticipant(reviewer, true);
  tabA.apply('cli-1', () => addComment('cli-1', payload, at(1)), 'prt_1');
  const lockless = new ShareStore('shr_nl', 'qn');
  lockless.lockless();
  assert.equal(lockless.readOnly, 'locks');
  assert.equal(lockless.start(), false);
  assert.equal(lockless.participant?.participantId, 'prt_1');
  assert.deepEqual(Object.keys(lockless.visible()), ['cli-1']);
  assert.equal(lockless.apply('cli-2', () => addComment('cli-2', payload, at(2)), 'prt_1'), false);
  assert.equal(lockless.saveParticipant({ ...reviewer, displayName: 'Renamed' }, false), false);
  assert.deepEqual(lockless.adoptable(), []);
  assert.equal(lockless.adopt('qa'), false);
  assert.deepEqual([...backing.keys()].filter(key => key.includes(':qn:')), [], 'it writes no queue');
  assert.equal(new ShareStore('shr_nl', 'qo').readOnly, null, 'another tab may still get its lock');
}));

test('tabs that join at once keep both reviewers, and every queued comment keeps its own token', () => withStorage(({ backing }) => {
  const tabA = tab('shr_id', 'qa');
  const tabB = tab('shr_id', 'qb');
  const second = { participantId: 'prt_2', participantToken: 'ptok_2', displayName: 'Bea' };
  // Neither tab had seen the other's reviewer when it joined.
  assert.equal(tabA.saveParticipant(reviewer, true), true);
  tabA.apply('cli-a', () => addComment('cli-a', payload, at(1)), 'prt_1');
  assert.equal(tabB.saveParticipant(second, true), true);
  tabB.apply('cli-b', () => addComment('cli-b', payload, at(2)), 'prt_2');

  // The current reviewer is the one stored last; tab A follows it, and still knows its own reviewer and token.
  tabA.reload();
  assert.equal(tabA.participant?.participantId, 'prt_2');
  assert.deepEqual([...tabA.participants.keys()].sort(), ['prt_1', 'prt_2']);
  assert.equal(tabA.queue['cli-a'].participantId, 'prt_1');
  assert.equal(tabA.participants.get('prt_1')?.participantToken, 'ptok_1');

  // A tab that adopts tab A's queue finds the token too, even after the current reviewer changed.
  const tabC = tab('shr_id', 'qc');
  tabC.adopt('qa');
  assert.equal(tabC.queue['cli-a'].participantId, 'prt_1');
  assert.equal(tabC.participants.get('prt_1')?.participantToken, 'ptok_1');

  // A rename keeps the reviewer's own key in step; renaming another reviewer leaves the current one alone.
  assert.equal(tabC.saveParticipant({ ...reviewer, displayName: 'Ada Renamed' }, false), true);
  assert.equal(JSON.parse(backing.get(participantStorageKey('shr_id'))!).participantId, 'prt_2');
  assert.equal(JSON.parse(backing.get(knownParticipantKey('shr_id', 'prt_1'))!).displayName, 'Ada Renamed');
  assert.equal(tabC.saveParticipant({ ...second, displayName: 'Bea Renamed' }, false), true);
  assert.equal(JSON.parse(backing.get(participantStorageKey('shr_id'))!).displayName, 'Bea Renamed');

  // Reviewers are never forgotten, even if storage loses the current one.
  backing.delete(participantStorageKey('shr_id'));
  tabC.reload();
  assert.equal(tabC.participant?.participantId, 'prt_2');
  assert.equal(new ShareStore('shr_id', 'qd').participants.size, 2);
}));

test('a write storage refuses is not applied and leaves the share read-only for the page', () => withStorage(({ backing, refuse }) => {
  const tabA = tab('shr_q', 'qa');
  tabA.saveParticipant(reviewer, true);
  const tabB = tab('shr_q', 'qb');
  assert.equal(tabA.apply('cli-q', () => addComment('cli-q', payload, at(1)), 'prt_1'), true);
  const key = queueEntryKey('shr_q', 'qa', 'cli-q');
  const before = backing.get(key);

  // Storage refuses tab A's edit: nothing changes, and A only reads from then on.
  refuse(value => value.includes('A newer'));
  assert.equal(tabA.apply('cli-q', entry => edit(entry, 'cli-q', 'A newer', 0), 'prt_1'), false);
  assert.equal(tabA.readOnly, 'storage');
  assert.equal(tabA.ready, false, 'it stops writing its queue');
  assert.equal(backing.get(key), before);
  assert.deepEqual(tabA.queue, {});
  assert.deepEqual(tabA.visible()['cli-q'].intent, { op: 'save', body: payload.body }, 'the tab shows what is stored');

  // Deleting the unsent comment is refused too, even with storage accepting writes again, so it is never published later.
  refuse(() => false);
  assert.equal(tabA.apply('cli-q', entry => deleteIntent(entry, 'cli-q', 0), 'prt_1'), false);
  assert.ok(backing.has(key));
  assert.equal(tabA.saveParticipant({ ...reviewer, displayName: 'Renamed' }, false), false);
  assert.equal(new ShareStore('shr_q', 'qr').readOnly, 'storage', 'the share stays read-only until the page reloads');

  // Tab A's queue is left for another tab to adopt, which keeps working; tab A shows what it stores.
  tabB.reload();
  assert.deepEqual(tabB.adoptable(), ['qa']);
  assert.equal(tabB.adopt('qa'), true);
  assert.equal(tabB.apply('cli-q', entry => edit(entry, 'cli-q', 'B text', 0), 'prt_1'), true);
  tabA.reload();
  assert.deepEqual(tabA.visible()['cli-q'].intent, { op: 'save', body: 'B text' });
}));

test('a full storage still shows the stored reviewer and comments, read-only', () => withStorage(({ backing, refuse }) => {
  backing.set(participantStorageKey('shr_full'), JSON.stringify(reviewer));
  backing.set(queueEntryKey('shr_full', 'qold', 'cli-f'), JSON.stringify({ ...addComment('cli-f', payload, at(1)), participantId: 'prt_1' }));
  refuse(() => true);
  const full = new ShareStore('shr_full', 'qa');
  assert.equal(full.readOnly, 'storage');
  assert.equal(full.start(), false);
  assert.equal(full.participant?.displayName, 'Ada');
  assert.deepEqual(Object.keys(full.visible()), ['cli-f']);
  assert.equal(full.apply('cli-g', () => addComment('cli-g', payload, at(2)), 'prt_1'), false);
  assert.deepEqual(Object.keys(full.visible()), ['cli-f']);
  assert.deepEqual(full.adoptable(), [], 'a read-only tab adopts nothing');

  // A new reviewer is not kept when storage refuses it.
  refuse(value => value.includes('ptok_new'));
  resetStorageProbeForTests();
  const fresh = tab('shr_new', 'qb');
  assert.equal(fresh.saveParticipant({ ...reviewer, participantToken: 'ptok_new' }, true), false);
  assert.equal(fresh.participant, null);
  assert.equal(backing.has(participantStorageKey('shr_new')), false);
}));

test('an edit is sent on the latest revision the viewer knows', () => {
  // The entry's confirmed revision is the latest the viewer knows, whatever the comment list says.
  const confirmedThree = settleSaved(edit(undefined, 'cli-1', 'Theirs', 2), serverComment('cli-1', 3, 'Other'))!;
  assert.equal(confirmedThree.revision, 3);
  assert.deepEqual(nextRequest(edit(confirmedThree, 'cli-1', 'Mine', 2)), { op: 'edit', body: 'Mine', baseRevision: 3 });
  // Without an entry, the comment's server revision.
  assert.deepEqual(nextRequest(edit(undefined, 'cli-1', 'Mine', 4)), { op: 'edit', body: 'Mine', baseRevision: 4 });

  // An edit on an unconfirmed comment rewrites its create.
  assert.deepEqual(nextRequest(edit(addComment('cli-2', payload), 'cli-2', 'Draft', 0)), { op: 'create', payload: { ...payload, body: 'Draft' } });
});

test('a late answer older than the confirmed revision never settles newer work', () => {
  // Tab A's create (revision 1) is answered late. Meanwhile revision 2 was
  // confirmed and the reviewer queued an edit back to the original text.
  const confirmedTwo = settleSaved(edit(sent(addComment('cli-1', payload)), 'cli-1', 'Second', 0), serverComment('cli-1', 1, payload.body))!;
  const atTwo = settleSaved(edit(confirmedTwo, 'cli-1', payload.body, 1), serverComment('cli-1', 2, 'Second'))!;
  assert.equal(atTwo.revision, 2);
  assert.deepEqual(nextRequest(atTwo), { op: 'edit', body: payload.body, baseRevision: 2 });

  // The body matches the late answer, but the server is at revision 2, so the edit must still be sent.
  const late = serverComment('cli-1', 1, payload.body);
  const createRequest = { op: 'create', payload } as const;
  assert.equal(settleSaved(atTwo, late), atTwo);
  assert.equal(settleConflict(atTwo, createRequest, late, 'Could not save'), atTwo);
  assert.deepEqual(nextRequest(settleConflict(atTwo, createRequest, late, 'Could not save')!), { op: 'edit', body: payload.body, baseRevision: 2 });

  // An answer at or after the confirmed revision still settles as before.
  assert.equal(settleSaved(atTwo, serverComment('cli-1', 3, payload.body)), null);
  assert.equal(conflict(atTwo, serverComment('cli-1', 3, payload.body)), null);
});

test('mergeServerAndOutbox overlays the latest intent of each comment', () => {
  const server = [
    serverComment('cli-1', 1, 'Server body 1'),
    serverComment('cli-2', 2, '', { kind: 'delete' }),
    serverComment('cli-4', 1, 'Server body 4'),
    serverComment('cli-5', 3, 'Saved in another tab'),
    serverComment('cli-8', 3, 'Older'),
  ];
  const outbox: Outbox = {
    'cli-1': edit(undefined, 'cli-1', 'Updated offline', 1, '2026-01-01T00:05:00Z'),
    'cli-2': deleteIntent(undefined, 'cli-2', 2)!,
    'cli-3': addComment('cli-3', { ...payload, kind: 'point', page: 2, rects: [], body: 'Offline point' }, '2026-01-01T00:06:00Z'),
    'cli-4': settleFailed(deleteIntent(undefined, 'cli-4', 1)!, { op: 'delete', revision: 1 }, { error: 'Closed', paused: true, rejected: false })!,
    // Rebased after a 409: the reviewer's text is shown and sent again.
    'cli-5': conflict(edit(undefined, 'cli-5', 'Mine', 2), serverComment('cli-5', 3, 'Saved in another tab'))!,
    'cli-6': deleteIntent(sent(addComment('cli-6', payload)), 'cli-6', 0)!,
    // Confirmed at revision 4 by another tab while this list still has revision 3.
    'cli-8': settleSaved(edit(undefined, 'cli-8', 'Newest', 3), serverComment('cli-8', 4, 'Confirmed'))!,
  };

  const merged = mergeServerAndOutbox(server, outbox);
  assert.deepEqual(merged.map(comment => [comment.clientId, comment.pending ?? null, comment.body]), [
    ['cli-1', 'edit', 'Updated offline'],
    ['cli-4', 'delete', 'Server body 4'],
    ['cli-5', 'edit', 'Mine'],
    ['cli-8', 'edit', 'Newest'],
    ['cli-3', 'create', 'Offline point'],
  ]);
  assert.equal(merged[3].revision, 4, 'an edit builds on the confirmed revision');

  const ann = commentToAnnotation(merged[4]);
  assert.equal(ann.id, 'cli-3');
  assert.equal(ann.key, 'snp_1');
  assert.equal(ann.kind, 'point');
  assert.equal(ann.comment, 'Offline point');
});

test('comment normalization enforces share contract bounds', () => {
  assert.deepEqual(normalizeRect([-0.5, 0.9, 1.5, 0.2]), [0, 0.2, 1, 0.9]);
  assert.equal(normalizeRects(Array.from({ length: 100 }, () => [0, 0, 1, 1])).length, SHARE_LIMITS.rectsPerComment);
  assert.equal(normalizeDisplayName('  Dr.\nAda\tLovelace\x00  '), 'Dr. Ada Lovelace');
  assert.equal(normalizeDisplayName('a'.repeat(120)).length, SHARE_LIMITS.displayNameChars);
  assert.equal(normalizeQuote('q'.repeat(5000)).length, SHARE_LIMITS.quoteChars);
});

test('comment text is validated by code point, never silently shortened', () => {
  const long = 'b'.repeat(SHARE_LIMITS.bodyChars + 3);
  assert.equal(normalizeBody(long), long, 'the reviewer text is kept whole');
  assert.equal(bodyTooLong(long), true);
  assert.equal(bodyTooLong(`  ${'b'.repeat(SHARE_LIMITS.bodyChars)}  `), false);

  // The relay counts code points: 10,000 emoji are 20,000 UTF-16 units but within the limit.
  const emoji = '😀'.repeat(SHARE_LIMITS.bodyChars);
  assert.equal(characterCount(emoji), SHARE_LIMITS.bodyChars);
  assert.equal(bodyTooLong(emoji), false);

  // Generated quotes are shortened on a code point boundary and stay well formed.
  const quote = normalizeQuote('a' + '😀'.repeat(SHARE_LIMITS.quoteChars));
  assert.equal(characterCount(quote), SHARE_LIMITS.quoteChars);
  assert.equal(/[\uD800-\uDFFF]/u.test(quote), false, 'no unpaired surrogate');
  assert.equal(quote.endsWith('😀'), true);
  assert.equal(normalizeQuote('x\uD800y\u0000z'), 'xyz');
});
