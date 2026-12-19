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
  addComment,
  deleteIntent,
  editIntent,
  keepMine,
  hasUnsavedStorage,
  isUnsaved,
  loadOutbox,
  markCreateSent,
  outboxStorageKey,
  readStorage,
  mergeServerAndOutbox,
  nextRequest,
  outboxConflicts,
  resetStorageProbeForTests,
  retryEntry,
  settleConflict,
  settleFailed,
  settleSaved,
  updateStoredEntry,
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

test('stored entries are independent per comment and re-read before each write', () => {
  resetStorageProbeForTests();
  // Two tabs, each with a stale view of the outbox, save different comments.
  updateStoredEntry('shr_1', 'prt_1', 'cli-a', () => addComment('cli-a', payload));
  updateStoredEntry('shr_1', 'prt_1', 'cli-b', () => addComment('cli-b', { ...payload, body: 'Other tab' }));
  assert.deepEqual(Object.keys(loadOutbox('shr_1', 'prt_1')).sort(), ['cli-a', 'cli-b']);

  // A transition sees what another tab last wrote for the same comment.
  updateStoredEntry('shr_1', 'prt_1', 'cli-a', entry => editIntent(entry, 'cli-a', 'Edited in tab two', 0));
  const seen: Array<OutboxEntry | undefined> = [];
  updateStoredEntry('shr_1', 'prt_1', 'cli-a', entry => {
    seen.push(entry);
    return entry ?? null;
  });
  assert.deepEqual(seen[0]?.intent, { op: 'save', body: 'Edited in tab two' });

  // Unresolved conflicts persist until the reviewer chooses.
  updateStoredEntry('shr_1', 'prt_1', 'cli-c', () => settleConflict(editIntent(undefined, 'cli-c', 'Mine', 1), serverComment('cli-c', 2, 'Theirs')));
  assert.equal(loadOutbox('shr_1', 'prt_1')['cli-c'].conflict?.body, 'Theirs');

  // Other participants and shares are separate, and a finished entry is removed.
  assert.deepEqual(loadOutbox('shr_1', 'prt_2'), {});
  assert.deepEqual(loadOutbox('shr_2', 'prt_1'), {});
  updateStoredEntry('shr_1', 'prt_1', 'cli-b', () => null);
  assert.deepEqual(Object.keys(loadOutbox('shr_1', 'prt_1')).sort(), ['cli-a', 'cli-c']);
  resetStorageProbeForTests();
});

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

test('a write storage refuses stays authoritative in the tab until it persists', () => {
  resetStorageProbeForTests();
  const backing = new Map<string, string>();
  let quota = Infinity;
  const localStorage = {
    get length() { return backing.size; },
    key: (index: number) => [...backing.keys()][index] ?? null,
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (value.length > quota) throw new DOMException('Quota exceeded', 'QuotaExceededError');
      backing.set(key, value);
    },
    removeItem: (key: string) => { backing.delete(key); },
  };
  const globals = globalThis as { window?: unknown };
  const previousWindow = globals.window;
  globals.window = { localStorage };
  try {
    const key = outboxStorageKey('shr_q', 'prt_q', 'cli-q');
    updateStoredEntry('shr_q', 'prt_q', 'cli-q', () => editIntent(undefined, 'cli-q', 'Short', 1));
    assert.equal(isUnsaved(key), false);

    // A longer edit does not fit; the tab keeps showing and settling it rather than the older stored text.
    quota = backing.get(key)!.length + 10;
    const longer = 'A much longer edit that no longer fits in browser storage';
    updateStoredEntry('shr_q', 'prt_q', 'cli-q', entry => editIntent(entry, 'cli-q', longer, 1));
    assert.match(backing.get(key)!, /"Short"/, 'storage still holds the older text');
    assert.deepEqual(loadOutbox('shr_q', 'prt_q')['cli-q'].intent, { op: 'save', body: longer });
    const seen: string[] = [];
    updateStoredEntry('shr_q', 'prt_q', 'cli-q', entry => {
      if (entry?.intent.op === 'save') seen.push(entry.intent.body);
      return entry ?? null;
    });
    assert.deepEqual(seen, [longer], 'settlement re-reads the tab copy');
    assert.equal(isUnsaved(key), true);
    assert.equal(hasUnsavedStorage(), true);

    // Once a write succeeds, storage holds it and the tab copy is dropped.
    quota = Infinity;
    updateStoredEntry('shr_q', 'prt_q', 'cli-q', entry => settleSaved(entry, serverComment('cli-q', 2, 'Short')));
    assert.equal(isUnsaved(key), false);
    assert.equal(hasUnsavedStorage(), false);
    assert.match(readStorage(key)!, /much longer edit/);
  } finally {
    globals.window = previousWindow;
    resetStorageProbeForTests();
  }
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
