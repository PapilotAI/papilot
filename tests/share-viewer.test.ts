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
  keepMine,
  markCreateSent,
  mergeServerAndOutbox,
  nextRequest,
  outboxConflicts,
  participantStorageKey,
  resetStorageProbeForTests,
  retryEntry,
  settleConflict,
  settleFailed,
  settleSaved,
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

test('a comment that never reached the server changes and cancels locally', () => {
  let entry: OutboxEntry | null = addComment('cli-1', payload, '2026-01-01T00:00:00Z');
  assert.deepEqual(nextRequest(entry), { op: 'create', payload });

  // Editing an unsent create rewrites its payload; there is still no baseRevision.
  entry = editIntent(entry, 'cli-1', 'Revised draft', 0);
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
  const editing = editIntent(undefined, 'cli-2', 'Edit A', 3);
  assert.deepEqual(nextRequest(editing), { op: 'edit', body: 'Edit A', baseRevision: 3 });
  const deleting = deleteIntent(editing, 'cli-2', 3);
  const settled = settleSaved(deleting!, serverComment('cli-2', 4, 'Edit A'));
  assert.deepEqual(nextRequest(settled!), { op: 'delete', revision: 4 });
});

test('editing while a save is in flight sends the newer text next', () => {
  // A sent create is frozen: the retry must be identical, the new text follows as an edit.
  const creating = sent(addComment('cli-1', payload));
  const edited = editIntent(creating, 'cli-1', 'Second thought', 0);
  assert.deepEqual(nextRequest(edited), { op: 'create', payload });
  const afterCreate = settleSaved(edited, serverComment('cli-1', 1, payload.body));
  assert.deepEqual(nextRequest(afterCreate!), { op: 'edit', body: 'Second thought', baseRevision: 1 });
  assert.equal(settleSaved(afterCreate!, serverComment('cli-1', 2, 'Second thought')), null);

  const editing = editIntent(undefined, 'cli-2', 'Edit A', 3);
  const newer = editIntent(editing, 'cli-2', 'Edit B', 3);
  const afterEdit = settleSaved(newer, serverComment('cli-2', 4, 'Edit A'));
  assert.deepEqual(nextRequest(afterEdit!), { op: 'edit', body: 'Edit B', baseRevision: 4 });
  // Edits made offline keep building on the confirmed revision.
  assert.deepEqual(nextRequest(editIntent(editing, 'cli-2', 'Edit C', 99)), { op: 'edit', body: 'Edit C', baseRevision: 3 });
});

test('a 409 shows the latest edit and waits for the reviewer', () => {
  const first = editIntent(undefined, 'cli-1', 'First edit', 3);
  const second = editIntent(first, 'cli-1', 'Second edit', 3);
  const server = serverComment('cli-1', 5, 'Changed elsewhere');
  const conflicted = settleConflict(second, server)!;

  assert.equal(nextRequest(conflicted), null, 'nothing is sent until the reviewer chooses');
  assert.deepEqual(outboxConflicts({ 'cli-1': conflicted })['cli-1'], {
    clientId: 'cli-1',
    attemptedOp: 'edit',
    attemptedBody: 'Second edit',
    serverComment: server,
  });
  assert.equal(retryEntry(conflicted)!.conflict, server, 'retrying does not drop the conflict');

  // An edit made while the conflict is shown replaces the text it shows.
  const third = editIntent(conflicted, 'cli-1', 'Third edit', 5);
  assert.equal(outboxConflicts({ 'cli-1': third })['cli-1'].attemptedBody, 'Third edit');

  // Reapplying rebases the latest text on the server version.
  assert.deepEqual(nextRequest(keepMine(third)!), { op: 'edit', body: 'Third edit', baseRevision: 5 });

  // A conflict whose server text already matches is resolved silently.
  assert.equal(settleConflict(second, serverComment('cli-1', 4, 'Second edit')), null);

  const deleting = settleConflict(deleteIntent(undefined, 'cli-2', 2)!, serverComment('cli-2', 3, 'Edited elsewhere'))!;
  assert.equal(outboxConflicts({ 'cli-2': deleting })['cli-2'].attemptedOp, 'delete');
  assert.deepEqual(nextRequest(keepMine(deleting)!), { op: 'delete', revision: 3 });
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
  const edited = editIntent(stale, 'cli-1', 'Shorter', 0);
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

test('stored entries are independent per comment and re-read before each write', () => withStorage(() => {
  // Two tabs, each with a stale view of the outbox, save different comments.
  const tabA = new ShareStore('shr_1');
  tabA.setParticipant(reviewer);
  const tabB = new ShareStore('shr_1');
  assert.equal(tabB.participant?.participantId, 'prt_1', 'the second tab finds the stored reviewer');
  tabA.apply('cli-a', () => addComment('cli-a', payload));
  tabB.apply('cli-b', () => addComment('cli-b', { ...payload, body: 'Other tab' }));
  assert.deepEqual(Object.keys(new ShareStore('shr_1').outbox).sort(), ['cli-a', 'cli-b']);

  // A transition sees what another tab last wrote for the same comment.
  tabB.apply('cli-a', entry => editIntent(entry, 'cli-a', 'Edited in tab two', 0));
  const seen: Array<OutboxEntry | undefined> = [];
  tabA.apply('cli-a', entry => {
    seen.push(entry);
    return entry ?? null;
  });
  assert.deepEqual(seen[0]?.intent, { op: 'save', body: 'Edited in tab two' });

  // Unresolved conflicts persist until the reviewer chooses.
  tabA.apply('cli-c', () => settleConflict(editIntent(undefined, 'cli-c', 'Mine', 1), serverComment('cli-c', 2, 'Theirs')));
  assert.equal(new ShareStore('shr_1').outbox['cli-c'].conflict?.body, 'Theirs');

  // Other shares are separate, and a finished entry is removed.
  assert.equal(new ShareStore('shr_2').participant, null);
  tabA.apply('cli-b', () => null);
  assert.deepEqual(Object.keys(new ShareStore('shr_1').outbox).sort(), ['cli-a', 'cli-c']);
  assert.equal(tabA.detached || tabB.detached, false);
}));

test('a tab whose write storage refuses detaches and never touches the stored entries again', () => withStorage(({ refuse }) => {
  const tabA = new ShareStore('shr_q');
  tabA.setParticipant(reviewer);
  const tabB = new ShareStore('shr_q');
  tabA.apply('cli-q', entry => editIntent(entry, 'cli-q', 'A text', 1));

  // Storage refuses tab A's next edit: A keeps it in memory, and stops using storage for this share.
  refuse(value => value.includes('A newer'));
  tabA.apply('cli-q', entry => editIntent(entry, 'cli-q', 'A newer', 1));
  assert.equal(tabA.detached, true);
  assert.deepEqual(tabA.outbox['cli-q'].intent, { op: 'save', body: 'A newer' });
  assert.equal(tabB.detached, false, 'other tabs keep using storage');

  // Tab B stores a newer edit of the same comment, then A's requests succeed.
  tabB.reload();
  tabB.apply('cli-q', entry => editIntent(entry, 'cli-q', 'B text', 1));
  tabA.apply('cli-q', entry => settleSaved(entry, serverComment('cli-q', 2, 'A text')));
  assert.deepEqual(nextRequest(tabA.outbox['cli-q']), { op: 'edit', body: 'A newer', baseRevision: 2 });
  tabA.apply('cli-q', entry => settleSaved(entry, serverComment('cli-q', 3, 'A newer')));
  assert.equal(tabA.outbox['cli-q'], undefined);

  // B's edit is still stored on revision 1, so the server answers it with a conflict instead of it being lost.
  const stored = new ShareStore('shr_q').outbox['cli-q'];
  assert.deepEqual(nextRequest(stored), { op: 'edit', body: 'B text', baseRevision: 1 });

  // A never reads the stored entries again, even after storage accepts writes.
  refuse(() => false);
  tabA.reload();
  assert.equal(tabA.outbox['cli-q'], undefined);
  tabA.apply('cli-r', () => addComment('cli-r', payload));
  assert.equal(new ShareStore('shr_q').outbox['cli-r'], undefined, 'a detached tab writes nothing');
}));

test('a reviewer storage refuses is kept in tab memory', () => withStorage(({ backing, refuse }) => {
  refuse(value => value.includes('ptok_1'));
  const tab = new ShareStore('shr_j');
  tab.setParticipant(reviewer);
  assert.equal(tab.detached, true);
  assert.equal(tab.participant?.participantId, 'prt_1');
  assert.equal(backing.has(participantStorageKey('shr_j')), false);
  tab.apply('cli-j', () => addComment('cli-j', payload));
  assert.equal(tab.outbox['cli-j'].intent.op, 'save');
  assert.equal([...backing.keys()].some(key => key.includes('outbox')), false);

  // Without any storage, the store starts detached.
  const globals = globalThis as { window?: unknown };
  const previous = globals.window;
  globals.window = {};
  resetStorageProbeForTests();
  try {
    assert.equal(new ShareStore('shr_none').detached, true);
  } finally {
    globals.window = previous;
    resetStorageProbeForTests();
  }
}));

test('a late answer older than the confirmed revision never settles newer work', () => {
  // Tab A's create (revision 1) is answered late. Meanwhile revision 2 was
  // confirmed and the reviewer queued an edit back to the original text.
  const confirmedTwo = settleSaved(editIntent(sent(addComment('cli-1', payload)), 'cli-1', 'Second', 0), serverComment('cli-1', 1, payload.body))!;
  const atTwo = settleSaved(editIntent(confirmedTwo, 'cli-1', payload.body, 1), serverComment('cli-1', 2, 'Second'))!;
  assert.equal(atTwo.revision, 2);
  assert.deepEqual(nextRequest(atTwo), { op: 'edit', body: payload.body, baseRevision: 2 });

  // The body matches the late answer, but the server is at revision 2, so the edit must still be sent.
  const late = serverComment('cli-1', 1, payload.body);
  assert.equal(settleSaved(atTwo, late), atTwo);
  assert.equal(settleConflict(atTwo, late), atTwo);
  assert.deepEqual(nextRequest(settleConflict(atTwo, late)!), { op: 'edit', body: payload.body, baseRevision: 2 });

  // An answer at or after the confirmed revision still settles as before.
  assert.equal(settleSaved(atTwo, serverComment('cli-1', 3, payload.body)), null);
  assert.equal(settleConflict(atTwo, serverComment('cli-1', 2, payload.body)), null);
});

test('mergeServerAndOutbox overlays the latest intent of each comment', () => {
  const server = [
    serverComment('cli-1', 1, 'Server body 1'),
    serverComment('cli-2', 2, '', { kind: 'delete' }),
    serverComment('cli-4', 1, 'Server body 4'),
    serverComment('cli-5', 3, 'Server version'),
  ];
  const outbox: Outbox = {
    'cli-1': editIntent(undefined, 'cli-1', 'Updated offline', 1, '2026-01-01T00:05:00Z'),
    'cli-2': deleteIntent(undefined, 'cli-2', 2)!,
    'cli-3': addComment('cli-3', { ...payload, kind: 'point', page: 2, rects: [], body: 'Offline point' }, '2026-01-01T00:06:00Z'),
    'cli-4': settleFailed(deleteIntent(undefined, 'cli-4', 1)!, { op: 'delete', revision: 1 }, { error: 'Closed', paused: true, rejected: false })!,
    'cli-5': settleConflict(editIntent(undefined, 'cli-5', 'Mine', 2), serverComment('cli-5', 3, 'Server version'))!,
    'cli-6': deleteIntent(sent(addComment('cli-6', payload)), 'cli-6', 0)!,
  };

  const merged = mergeServerAndOutbox(server, outbox);
  assert.deepEqual(merged.map(comment => [comment.clientId, comment.pending ?? null, comment.body]), [
    ['cli-1', 'edit', 'Updated offline'],
    ['cli-4', 'delete', 'Server body 4'],
    ['cli-5', null, 'Server version'],
    ['cli-3', 'create', 'Offline point'],
  ]);

  const ann = commentToAnnotation(merged[3]);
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
