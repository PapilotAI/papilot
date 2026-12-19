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
  mergeServerAndOutbox,
  nextRequest,
  outboxStorageKey,
  parseEditorMessage,
  participantStorageKey,
  resetStorageProbeForTests,
  retryEntry,
  settleConflict,
  settleFailed,
  settleSaved,
  type EditorHandoff,
  type Outbox,
  type OutboxEntry,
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

test('only the editor tab writes the outbox; it keeps it in memory and writes it through', () => withStorage(({ backing }) => {
  const editor = new ShareStore('shr_1');
  editor.editing = true;
  assert.equal(editor.setParticipant(reviewer), true);
  const reader = new ShareStore('shr_1');
  assert.equal(reader.participant?.participantId, 'prt_1', 'another tab finds the stored reviewer');

  // A tab that is not the editor changes nothing, and is not read-only for it.
  assert.equal(reader.apply('cli-r', () => addComment('cli-r', payload)), false);
  assert.equal(reader.setParticipant({ ...reviewer, displayName: 'Other' }), false);
  assert.equal(reader.readOnly, false);
  assert.equal(backing.has(outboxStorageKey('shr_1', 'prt_1', 'cli-r')), false);

  // The editor writes each comment's entry under its own key, and readers see it on reload.
  assert.equal(editor.apply('cli-a', () => addComment('cli-a', payload)), true);
  assert.equal(editor.apply('cli-b', () => addComment('cli-b', { ...payload, body: 'Second' })), true);
  reader.reload();
  assert.deepEqual(Object.keys(reader.outbox).sort(), ['cli-a', 'cli-b']);

  // Transitions build on the editor's own entry, never on a copy re-read from storage.
  backing.set(outboxStorageKey('shr_1', 'prt_1', 'cli-a'), JSON.stringify(edit(undefined, 'cli-a', 'Stray write', 1)));
  const seen: Array<OutboxEntry | undefined> = [];
  editor.apply('cli-a', entry => {
    seen.push(entry);
    return entry ?? null;
  });
  assert.deepEqual(seen[0]?.intent, { op: 'save', body: payload.body });
  assert.deepEqual(JSON.parse(backing.get(outboxStorageKey('shr_1', 'prt_1', 'cli-a'))!).intent, { op: 'save', body: payload.body });

  // A new editor starts from what is stored; other shares are separate, and a finished entry is removed.
  assert.equal(new ShareStore('shr_2').participant, null);
  editor.apply('cli-b', () => null);
  assert.deepEqual(Object.keys(new ShareStore('shr_1').outbox), ['cli-a']);
}));

test('a write storage refuses is not applied and leaves the share read-only for the page', () => withStorage(({ backing, refuse }) => {
  const tabA = new ShareStore('shr_q');
  tabA.editing = true;
  tabA.setParticipant(reviewer);
  const tabB = new ShareStore('shr_q');
  assert.equal(tabA.apply('cli-q', () => addComment('cli-q', payload)), true);
  const stored = backing.get(outboxStorageKey('shr_q', 'prt_1', 'cli-q'));

  // Storage refuses tab A's edit: nothing changes, and A only reads from then on.
  refuse(value => value.includes('A newer'));
  assert.equal(tabA.apply('cli-q', entry => edit(entry, 'cli-q', 'A newer', 0)), false);
  assert.equal(tabA.readOnly, true);
  assert.equal(tabA.editing, false, 'it stops being the editor');
  assert.equal(backing.get(outboxStorageKey('shr_q', 'prt_1', 'cli-q')), stored);
  assert.deepEqual(tabA.outbox['cli-q'].intent, { op: 'save', body: payload.body }, 'the tab shows what is stored');

  // Deleting the unsent comment is refused too, even with storage accepting writes again, so it is never published later.
  refuse(() => false);
  assert.equal(tabA.apply('cli-q', entry => deleteIntent(entry, 'cli-q', 0)), false);
  assert.ok(backing.has(outboxStorageKey('shr_q', 'prt_1', 'cli-q')));
  assert.equal(tabA.setParticipant({ ...reviewer, displayName: 'Renamed' }), false);
  assert.equal(new ShareStore('shr_q').readOnly, true, 'the share stays read-only until the page reloads');

  // A read-only tab still follows what the next editor stores.
  assert.equal(tabB.readOnly, false);
  tabB.editing = true;
  tabB.reload();
  assert.equal(tabB.apply('cli-q', entry => edit(entry, 'cli-q', 'B text', 0)), true);
  tabA.reload();
  assert.deepEqual(tabA.outbox['cli-q'].intent, { op: 'save', body: 'B text' });
  assert.equal(new ShareStore('shr_other').readOnly, false, 'other shares are unaffected');
}));

test('a full storage still shows the stored reviewer and comments, read-only', () => withStorage(({ backing, refuse }) => {
  const at = '2026-01-01T00:00:00Z';
  backing.set(participantStorageKey('shr_full'), JSON.stringify(reviewer));
  backing.set(outboxStorageKey('shr_full', 'prt_1', 'cli-f'), JSON.stringify(addComment('cli-f', payload, at)));
  refuse(() => true);
  const tab = new ShareStore('shr_full');
  assert.equal(tab.readOnly, true);
  assert.equal(tab.participant?.displayName, 'Ada');
  assert.deepEqual(Object.keys(tab.outbox), ['cli-f']);
  assert.equal(tab.apply('cli-g', () => addComment('cli-g', payload, at)), false);
  assert.deepEqual(Object.keys(tab.outbox), ['cli-f']);

  // A new reviewer is not kept when storage refuses it.
  const fresh = new ShareStore('shr_new');
  fresh.editing = true;
  assert.equal(fresh.setParticipant(reviewer), false);
  assert.equal(fresh.participant, null);
  assert.equal(backing.has(participantStorageKey('shr_new')), false);
}));

test('an entry an earlier build stopped at a conflict still loads and sends', () => withStorage(({ backing }) => {
  backing.set(participantStorageKey('shr_old'), JSON.stringify(reviewer));
  const stored = { ...edit(undefined, 'cli-o', 'Mine', 2, '2026-01-01T00:00:00Z'), conflict: serverComment('cli-o', 3, 'Theirs') };
  backing.set(outboxStorageKey('shr_old', 'prt_1', 'cli-o'), JSON.stringify(stored));
  const tab = new ShareStore('shr_old');
  tab.editing = true;
  const entry = tab.outbox['cli-o'];
  assert.equal('conflict' in entry, false, 'the old field is dropped');
  assert.deepEqual(nextRequest(entry), { op: 'edit', body: 'Mine', baseRevision: 2 });
  // Its 409 then rebases it like any other entry.
  assert.deepEqual(nextRequest(conflict(entry, serverComment('cli-o', 3, 'Theirs'))!), { op: 'edit', body: 'Mine', baseRevision: 3 });
  assert.equal(tab.apply('cli-o', retryEntry), true);
  assert.equal('conflict' in JSON.parse(backing.get(outboxStorageKey('shr_old', 'prt_1', 'cli-o'))!), false, 'and not written back');
}));

// What a tab posts to the share's other tabs, as they receive it.
const received = (handoff: EditorHandoff | null) => parseEditorMessage(structuredClone(handoff)) as EditorHandoff;
const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, '0')}.000Z`;

test('the next editor merges what the tab it took over still wrote, and later copies change nothing', () => withStorage(({ backing }) => {
  const tabA = new ShareStore('shr_h');
  assert.equal(tabA.startEditing(), true);
  tabA.setParticipant(reviewer);
  tabA.apply('cli-1', () => sent(addComment('cli-1', payload, at(1))));

  // Tab B takes over and loads storage; tab A, not yet told, still writes.
  const tabB = new ShareStore('shr_h');
  assert.equal(tabB.startEditing(), true);
  assert.equal(tabB.term, tabA.term + 1, 'each editor stores the next term');
  tabA.apply('cli-1', entry => edit(entry, 'cli-1', 'Latest text', 0, at(2)));
  tabA.apply('cli-2', () => addComment('cli-2', { ...payload, body: 'Second' }, at(3)));
  // B's create lands, and B settles its own copy, which removes the stored entry holding A's newer text.
  assert.equal(tabB.apply('cli-1', entry => settleSaved(entry, serverComment('cli-1', 1, payload.body))), true);
  assert.equal(backing.has(outboxStorageKey('shr_h', 'prt_1', 'cli-1')), false);

  // Tab A learns it lost editing: it writes nothing more and hands B what it held.
  const handoff = tabA.stopEditing();
  assert.equal(tabA.editing, false);
  assert.equal(tabA.apply('cli-1', () => null), false);
  assert.deepEqual(tabB.mergeHandoff(received(handoff)), { participant: false });
  assert.deepEqual(tabB.outbox['cli-1'].intent, { op: 'save', body: 'Latest text' });
  assert.deepEqual(nextRequest(tabB.outbox['cli-1']), { op: 'create', payload }, 'the finished create is sent again and converges');
  assert.deepEqual(JSON.parse(backing.get(outboxStorageKey('shr_h', 'prt_1', 'cli-2'))!).intent, { op: 'save', body: 'Second' }, 'written through');

  // A late copy of the message cannot bring back what B finished or replace what B changed since.
  tabB.apply('cli-1', () => null);
  tabB.apply('cli-2', entry => edit(entry, 'cli-2', 'Newer in B', 0, at(4)));
  assert.deepEqual(tabB.mergeHandoff(received(handoff)), { participant: false });
  assert.equal(tabB.outbox['cli-1'], undefined);
  assert.deepEqual(tabB.outbox['cli-2'].intent, { op: 'save', body: 'Newer in B' });
  // B's own copy that confirmed a later revision keeps it when it adopts newer text.
  tabB.apply('cli-2', entry => settleConflict(entry, nextRequest(entry!)!, serverComment('cli-2', 3, 'Elsewhere'), 'Could not save'));
  const newer = received({ ...handoff!, outbox: { 'cli-2': { ...handoff!.outbox['cli-2'], intent: { op: 'save', body: 'Newest' }, updatedAt: at(5) } } });
  tabB.mergeHandoff(newer);
  assert.deepEqual(nextRequest(tabB.outbox['cli-2']), { op: 'edit', body: 'Newest', baseRevision: 3 });

  // Only the direct successor merges: a message from an older term is ignored, and so is one sent to a tab that does not edit.
  const tabC = new ShareStore('shr_h');
  assert.equal(tabC.mergeHandoff(newer), null);
  tabC.startEditing();
  assert.equal(tabC.mergeHandoff(newer), null);
  assert.equal(tabC.outbox['cli-2'].intent.op === 'save' && tabC.outbox['cli-2'].intent.body, 'Newest', 'it loaded what B stored');
  assert.equal(parseEditorMessage({ type: 'handoff', from: 1, participant: {}, outbox: {} }), null);
}));

test('a reviewer a tab joined as after the next editor loaded moves with the handoff', () => withStorage(({ backing }) => {
  const tabA = new ShareStore('shr_j');
  tabA.startEditing();
  const tabB = new ShareStore('shr_j');
  tabB.startEditing();
  assert.equal(tabB.participant, null);
  tabA.setParticipant(reviewer);
  tabA.apply('cli-j', () => addComment('cli-j', payload, at(1)));
  assert.deepEqual(tabB.mergeHandoff(received(tabA.stopEditing())), { participant: true });
  assert.equal((tabB.participant as { participantId: string } | null)?.participantId, 'prt_1');
  assert.ok(tabB.outbox['cli-j']);
  assert.ok(backing.has(outboxStorageKey('shr_j', 'prt_1', 'cli-j')));
  // A tab that holds no entries and did not change the reviewer posts nothing.
  backing.set(participantStorageKey('shr_k'), JSON.stringify(reviewer));
  const tabC = new ShareStore('shr_k');
  tabC.startEditing();
  assert.equal(tabC.stopEditing(), null);
  // Entries of another reviewer are not merged.
  const other = new ShareStore('shr_j');
  other.startEditing();
  const theirs = received({ type: 'handoff', from: other.term - 1, participant: { ...reviewer, participantId: 'prt_2', participantToken: 'ptok_2' }, outbox: {} });
  assert.equal(other.mergeHandoff(theirs), null);
}));

test('the latest name the server confirmed wins, whichever tab learns of it', () => withStorage(() => {
  const tab = new ShareStore('shr_n');
  tab.startEditing();
  tab.setParticipant({ ...reviewer, nameUpdatedAt: at(2) });
  assert.equal(tab.adoptName('prt_1', 'Earlier rename', at(1)), false);
  assert.equal(tab.adoptName('prt_2', 'Someone else', at(3)), false);
  assert.equal(tab.adoptName('prt_1', 'Later rename', at(3)), true);
  assert.equal(new ShareStore('shr_n').participant?.displayName, 'Later rename');
  const reader = new ShareStore('shr_n');
  assert.equal(reader.adoptName('prt_1', 'Not the editor', at(4)), false);
  assert.deepEqual(parseEditorMessage({ type: 'name', participantId: 'prt_1', displayName: 'X', at: at(5) }), { type: 'name', participantId: 'prt_1', displayName: 'X', at: at(5) });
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
