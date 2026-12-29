import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { SHARE_HEADER_ACCOUNT, SHARE_HEADER_LINK, SHARE_HEADER_PARTICIPANT, SHARE_LIMITS, SHARE_SIGN_IN_SCOPE, type ShareGuestComment, type ShareGuestVersion } from '../src/share-contract.ts';
import {
  ACCOUNT_STORAGE_KEY,
  SIGN_IN_HINT_STORAGE_KEY,
  SIGN_IN_STORAGE_KEY,
  clearAccount,
  dismissSignInHint,
  pkceChallenge,
  randomSecret,
  readAccount,
  signInHintDismissed,
  signInUrl,
  keepSignInTripComment,
  takeSignInArrival,
  writeAccount,
  writeSignInTrip,
} from '../src/web/share/account.ts';
import {
  ShareApiError, claimParticipant, createParticipant, createSession, deleteComment, deleteSession, errorFromResponse, fetchAccount, fetchPdf, fetchShare,
  linkState, listComments, putComment, putCommentFollowing, renameParticipant, sendComments,
} from '../src/web/share/api.ts';
import {
  afterSend,
  bodyTooLong,
  characterCount,
  commentToAnnotation,
  commentsOn,
  formatWhen,
  latestVersion,
  markOf,
  markPlace,
  mergeLoaded,
  nextClientId,
  normalizeBody,
  normalizeDisplayName,
  normalizeQuote,
  normalizeRect,
  normalizeRects,
  placeOn,
  sendState,
  undoClientId,
  unsentCount,
  unsentText,
  versionOptions,
  withComment,
} from '../src/web/share/comment-model.ts';
import {
  NAME_STORAGE_KEY,
  joinLockName,
  joinShare,
  readPreferredName,
  readReviewer,
  reviewerKey,
  storageWritable,
  writeReviewer,
  type GuestReviewer,
} from '../src/web/share/storage.ts';
import { parseShareLinkInput, readTokenFromHash } from '../src/web/share/token.ts';

// Browser globals the viewer reaches for, replaced per test and put back afterwards.
const originals = new Map<string, PropertyDescriptor | undefined>();
function setGlobal(name: 'localStorage' | 'sessionStorage' | 'window' | 'navigator' | 'fetch', descriptor: PropertyDescriptor) {
  if (!originals.has(name)) originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { configurable: true, ...descriptor });
}
afterEach(() => {
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete (globalThis as Record<string, unknown>)[name];
  }
  originals.clear();
});

/**
 * An in-memory localStorage; `refuse` makes every write fail, as blocked or full storage does, and `lag` shows a write
 * only after that many ms, as another tab may see it.
 */
function useStorage({ refuse = false, lag = 0 } = {}) {
  const items = new Map<string, string>();
  setGlobal('localStorage', {
    value: {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (refuse) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        if (lag) setTimeout(() => items.set(key, String(value)), lag);
        else items.set(key, String(value));
      },
      removeItem: (key: string) => { items.delete(key); },
    },
  });
  return items;
}

/** Web Locks as the viewer uses them: one holder per name, the rest wait their turn or, with `ifAvailable`, get no lock. `names` records each lock granted. */
type Run = (lock: { name: string } | null) => unknown;
function useLocks(locks?: { request: (name: string, options: { ifAvailable?: boolean } | Run, run?: Run) => Promise<unknown> }) {
  const tails = new Map<string, Promise<unknown>>();
  const open = new Map<string, number>();
  const names: string[] = [];
  setGlobal('navigator', {
    value: {
      locks: locks ?? {
        async request(name: string, options: { ifAvailable?: boolean } | Run, run?: Run) {
          const callback = typeof options === 'function' ? options : run!;
          if (typeof options !== 'function' && options.ifAvailable && open.get(name)) return callback(null);
          open.set(name, (open.get(name) ?? 0) + 1);
          const turn = (tails.get(name) ?? Promise.resolve()).then(() => {
            names.push(name);
            return callback({ name });
          }).finally(() => { open.set(name, open.get(name)! - 1); });
          tails.set(name, turn.catch(() => {}));
          return turn;
        },
      },
    },
  });
  return names;
}
const useNoLocks = () => setGlobal('navigator', { value: {} });

/** A request held until `release` is called, so a test decides what happens while it is in flight. */
function gate<T>(value: T) {
  let release!: () => void;
  const opened = new Promise<void>(resolve => { release = resolve; });
  return { release, wait: async () => { await opened; return value; } };
}

const reviewer = (n: number, displayName = 'Ada'): GuestReviewer => ({ participantId: `prt_${n}`, participantToken: `ptok_${n}`, displayName });

test('token parsing reads fragments and pasted links locally', () => {
  const token = 'Xk3_aB9cD0eF1gH2iJ3kL4';
  assert.equal(readTokenFromHash(`#${token}`), token);
  assert.equal(readTokenFromHash(''), null);
  assert.equal(readTokenFromHash('#bad token!'), null);
  assert.equal(parseShareLinkInput(`https://share.papilot.ai/#${token}`), token);
  assert.equal(parseShareLinkInput(`  #${token}  `), token);
  assert.equal(parseShareLinkInput(token), token);
  assert.equal(parseShareLinkInput('https://share.papilot.ai/'), null);
  assert.equal(parseShareLinkInput(`https://share.papilot.ai/?token=${token}`), null, 'a token is only ever read from the fragment');
  assert.equal(parseShareLinkInput('not a link'), null);
});

test('the reviewer is stored under the share, and their name is offered next time', () => {
  const items = useStorage();
  assert.equal(readReviewer('shr_1'), null);
  assert.equal(readPreferredName(), '');
  assert.equal(writeReviewer('shr_1', { ...reviewer(1), extra: 'dropped' } as GuestReviewer), true);
  assert.deepEqual(readReviewer('shr_1'), reviewer(1));
  assert.deepEqual(JSON.parse(items.get(reviewerKey('shr_1'))!), reviewer(1), 'only the identity is stored');
  assert.equal(readReviewer('shr_2'), null, 'a reviewer belongs to one share');
  assert.equal(readPreferredName(), 'Ada');
  assert.deepEqual([...items.keys()].sort(), [NAME_STORAGE_KEY, reviewerKey('shr_1')].sort());
  assert.equal(storageWritable(), true);
  assert.deepEqual([...items.keys()].sort(), [NAME_STORAGE_KEY, reviewerKey('shr_1')].sort(), 'the probe leaves nothing behind');
});

test('a corrupt or incomplete stored reviewer reads as none', () => {
  const items = useStorage();
  for (const raw of ['{', 'null', '[]', '"prt_1"', JSON.stringify({ participantId: 'prt_1', displayName: 'Ada' }), JSON.stringify({ participantId: '', participantToken: 'ptok_1', displayName: 'Ada' })]) {
    items.set(reviewerKey('shr_1'), raw);
    assert.equal(readReviewer('shr_1'), null, raw);
  }
});

test('storage that cannot be written leaves the reviewer to the tab', async () => {
  useStorage({ refuse: true });
  useNoLocks();
  assert.equal(storageWritable(), false);
  assert.equal(writeReviewer('shr_1', reviewer(1)), false);
  assert.equal(readReviewer('shr_1'), null);
  assert.deepEqual(await joinShare('shr_1', async () => reviewer(1)), { reviewer: reviewer(1), stored: false });

  // Where the browser blocks site data, even reaching for localStorage throws.
  setGlobal('localStorage', { get: () => { throw new DOMException('The operation is insecure.', 'SecurityError'); } });
  assert.equal(storageWritable(), false);
  assert.equal(readReviewer('shr_1'), null);
  assert.equal(readPreferredName(), '');
  assert.deepEqual(await joinShare('shr_1', async () => reviewer(2)), { reviewer: reviewer(2), stored: false });
});

test('tabs that join at the same moment become one reviewer under the Web Lock', async () => {
  useStorage();
  const names = useLocks();
  const first = gate(reviewer(1));
  let created = 0;
  const create = (answer: () => Promise<GuestReviewer>) => () => { created += 1; return answer(); };
  const a = joinShare('shr_1', create(first.wait));
  const b = joinShare('shr_1', create(async () => reviewer(2, 'Grace')));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(created, 1, 'the second tab waits for the lock instead of joining');
  first.release();
  assert.deepEqual(await a, { reviewer: reviewer(1), stored: true });
  assert.deepEqual(await b, { reviewer: reviewer(1), stored: true }, 'the second tab reads storage again and finds the first');
  assert.equal(created, 1);
  assert.deepEqual(names, [joinLockName('shr_1'), joinLockName('shr_1')]);

  // A later visit finds the stored reviewer without asking the server.
  assert.deepEqual(await joinShare('shr_1', create(async () => reviewer(3))), { reviewer: reviewer(1), stored: true });
  assert.equal(created, 1);
  // Another share is another reviewer, under its own lock.
  assert.deepEqual(await joinShare('shr_2', create(async () => reviewer(4))), { reviewer: reviewer(4), stored: true });
  assert.equal(names.at(-1), joinLockName('shr_2'));
});

test('a tab that gets the lock before the other tab\'s reviewer shows in storage waits for it', async () => {
  useStorage({ lag: 60 });
  useLocks();
  const first = gate(reviewer(1));
  let created = 0;
  const create = (answer: () => Promise<GuestReviewer>) => () => { created += 1; return answer(); };
  const a = joinShare('shr_1', create(first.wait));
  const b = joinShare('shr_1', create(async () => reviewer(2, 'Grace')));
  await new Promise(resolve => setImmediate(resolve));
  first.release();
  assert.deepEqual(await a, { reviewer: reviewer(1), stored: true });
  assert.deepEqual(await b, { reviewer: reviewer(1), stored: true });
  assert.equal(created, 1, 'the second tab sends no join of its own');

  // When the first tab's join fails there is nothing to wait for, and the second joins after a moment.
  useStorage();
  const refused = joinShare('shr_2', async () => { throw new ShareApiError(429, 'rate_limited', 'Too many requests'); });
  const joined = joinShare('shr_2', async () => reviewer(3, 'Grace'));
  await assert.rejects(refused, { code: 'rate_limited' });
  assert.deepEqual(await joined, { reviewer: reviewer(3, 'Grace'), stored: true });
});

test('without Web Locks each tab may join, and every tab keeps the reviewer stored first', async () => {
  useStorage();
  useNoLocks();
  const first = gate(reviewer(1)), second = gate(reviewer(2, 'Grace'));
  const a = joinShare('shr_1', first.wait);
  const b = joinShare('shr_1', second.wait);
  second.release();
  assert.deepEqual(await b, { reviewer: reviewer(2, 'Grace'), stored: true });
  first.release();
  assert.deepEqual(await a, { reviewer: reviewer(2, 'Grace'), stored: true }, 'the tab answered last keeps the one already stored');
  assert.deepEqual(readReviewer('shr_1'), reviewer(2, 'Grace'));
});

test('a browser that refuses the lock joins without it, and a failed join is sent once', async () => {
  useStorage();
  let created = 0;
  useLocks({ request: async () => { throw new DOMException('The request was denied.', 'SecurityError'); } });
  assert.deepEqual(await joinShare('shr_1', async () => { created += 1; return reviewer(1); }), { reviewer: reviewer(1), stored: true });
  assert.equal(created, 1);

  useLocks();
  await assert.rejects(joinShare('shr_2', async () => { created += 1; throw new ShareApiError(429, 'rate_limited', 'Too many requests'); }), { code: 'rate_limited' });
  assert.equal(created, 2, 'the failure is the reviewer\'s to retry: the join is not repeated outside the lock');
  assert.equal(readReviewer('shr_2'), null);
});

function comment(clientId: string, body: string, extra: Partial<ShareGuestComment> = {}): ShareGuestComment {
  return {
    commentId: `cmt_${clientId}`,
    clientId,
    kind: null,
    page: 0,
    rect: [0.1, 0.1, 0.4, 0.2],
    rects: [[0.1, 0.1, 0.4, 0.2]],
    quote: 'Alpha',
    body,
    // Made on the first version, and never sent.
    version: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    sentAt: null,
    pending: true,
    placements: [],
    ...extra,
  };
}
const at = (minute: number) => ({ createdAt: `2026-01-01T00:${String(minute).padStart(2, '0')}:00.000Z` });
const none: ReadonlySet<string> = new Set();

test('comment text and marks are normalized to what the service accepts', () => {
  assert.deepEqual(normalizeRect([0.5, 0.9, 0.1, 0.2]), [0.1, 0.2, 0.5, 0.9]);
  assert.deepEqual(normalizeRect([-1, Number.NaN, 2, Number.POSITIVE_INFINITY]), [0, 0, 1, 0]);
  assert.equal(normalizeRects(Array.from({ length: SHARE_LIMITS.rectsPerComment + 5 }, () => [0, 0, 1, 1] as [number, number, number, number])).length, SHARE_LIMITS.rectsPerComment);
  assert.equal(normalizeDisplayName('  Ada \n Lovelace\u0000 '), 'Ada Lovelace');
  assert.equal(characterCount(normalizeDisplayName('😀'.repeat(SHARE_LIMITS.displayNameChars + 3))), SHARE_LIMITS.displayNameChars);
  // What is left after the cut must still show: the service refuses a name of joiners, fillers or direction marks alone.
  assert.equal(normalizeDisplayName('\u200D'.repeat(SHARE_LIMITS.displayNameChars) + 'Ada'), '');
  assert.deepEqual(['\u3164', '\u115F\uFFA0', '\u2800', '\u200E\u200F\u061C'].map(normalizeDisplayName), ['', '', '', '']);
  assert.equal(normalizeDisplayName('\u200EAda\u200F Lovelace'), 'Ada Lovelace');
  assert.equal(normalizeBody('  keep\nlines \ud800 '), 'keep\nlines');

  // Limits count code points, as the service does: an emoji is one character.
  assert.equal(bodyTooLong('😀'.repeat(SHARE_LIMITS.bodyChars)), false);
  assert.equal(bodyTooLong('😀'.repeat(SHARE_LIMITS.bodyChars + 1)), true);
  assert.equal(bodyTooLong(` ${'a'.repeat(SHARE_LIMITS.bodyChars)} `), false, 'surrounding space is not sent');
  // A generated quote is shortened by code point, never through a surrogate pair.
  assert.equal(normalizeQuote(` ${'😀'.repeat(SHARE_LIMITS.quoteChars + 2)}`), '😀'.repeat(SHARE_LIMITS.quoteChars));
});

test('a comment keeps its mark between saves and maps onto a workspace note', () => {
  const saved = comment('c1', 'First', { kind: 'point', page: 2, quote: '', version: 3 });
  assert.deepEqual(markOf(saved), { version: 3, kind: 'point', page: 2, rect: saved.rect, rects: saved.rects, quote: '', body: 'First' }, 'a save names the version the mark was made on');
  assert.equal(markPlace(markOf(saved)), markPlace({ ...markOf(saved), body: 'Second', quote: 'changed' }), 'the place ignores the text');
  assert.notEqual(markPlace(markOf(saved)), markPlace({ ...markOf(saved), page: 3 }));
  assert.notEqual(markPlace(markOf(saved)), markPlace({ ...markOf(saved), kind: null }));
  assert.notEqual(markPlace(markOf(saved)), markPlace({ ...markOf(saved), version: 2 }), 'the same place on another version is another mark');

  const note = commentToAnnotation(saved);
  assert.equal(note.id, 'c1');
  assert.equal(note.kind, 'point');
  assert.equal(note.comment, 'First');
  assert.equal(note.page, 2);
  assert.equal('kind' in commentToAnnotation(comment('c2', 'Plain')), false, 'a plain comment has no kind, as on Annotation');
});

test('a saved comment takes its place in the list', () => {
  const list = [comment('a', 'A'), comment('b', 'B')];
  assert.deepEqual(withComment(list, comment('b', 'B2')).map(item => item.body), ['A', 'B2']);
  assert.deepEqual(withComment(list, comment('c', 'C')).map(item => item.body), ['A', 'B', 'C']);
  // Written again after another tab deleted it, it takes the deleted one's place, once also when a load listed it already.
  assert.deepEqual(withComment(list, comment('c', 'C'), 'a').map(item => item.body), ['C', 'B']);
  assert.deepEqual(withComment([...list, comment('c', 'C')], comment('c', 'C2'), 'a').map(item => item.body), ['C2', 'B']);
  assert.deepEqual(withComment([...list, comment('c', 'C')], comment('c', 'C2'), 'gone').map(item => item.body), ['A', 'B', 'C2']);
  // A comment whose deletion was taken back returns to where the service lists it, among those made before and after it.
  const made = [comment('a', 'A', at(1)), comment('c', 'C', at(3))];
  assert.deepEqual(withComment(made, comment('b', 'B', at(2))).map(item => item.body), ['A', 'B', 'C']);
  assert.deepEqual(withComment(made, comment('d', 'D', at(3))).map(item => item.body), ['A', 'C', 'D'], 'made at the same moment, it follows');
  assert.deepEqual(withComment(made, comment('e', 'E', { createdAt: 'unreadable' })).map(item => item.body), ['A', 'C', 'E']);
});

test('a deleted comment is written again under one new id, however often that is tried', async () => {
  const deleted = 'a3f1c2d4-0b5e-4f6a-8c7d-9e0f1a2b3c4d';
  const next = await nextClientId(deleted, 'edit');
  assert.match(next, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(await nextClientId(deleted, 'edit'), next);
  assert.notEqual(await nextClientId(next, 'edit'), next);
  // An edit another tab still held and an Undo here keep both texts.
  assert.notEqual(await nextClientId(deleted, 'undo'), next);
});

test('a loaded list replaces the one on screen', () => {
  const shown = [comment('a', 'A', at(1)), comment('b', 'B', at(2))];
  const loaded = [comment('a', 'A from another tab', at(1)), comment('c', 'C from another tab', at(3))];
  assert.deepEqual(mergeLoaded(loaded, shown, none, none), loaded, 'changed, deleted and new comments all follow the server');
});

test('a list that raced a save does not undo it', () => {
  const created = comment('new', 'Just saved', at(9));
  // The list was read before the create landed: the new comment stays, last.
  assert.deepEqual(mergeLoaded([comment('a', 'A', at(1))], [comment('a', 'A', at(1)), created], new Set(['new']), none).map(item => item.clientId), ['a', 'new']);
  // The list was read before an edit landed: the saved text stays, in the server's place.
  const edited = mergeLoaded([comment('a', 'Old', at(1)), comment('b', 'B', at(2))], [comment('a', 'Edited', at(1)), comment('b', 'B', at(2))], new Set(['a']), none);
  assert.deepEqual(edited.map(item => item.body), ['Edited', 'B']);
  // The list was read before a delete landed: the comment stays gone.
  assert.deepEqual(mergeLoaded([comment('a', 'A', at(1)), comment('b', 'B', at(2))], [comment('b', 'B', at(2))], new Set(['a']), none).map(item => item.clientId), ['b']);
  // A save still in flight for a new comment: the list may already have it, and its answer adds it.
  assert.deepEqual(mergeLoaded([comment('a', 'A', at(1)), comment('new', 'Landed', at(9))], [comment('a', 'A', at(1))], new Set(['new']), none).map(item => item.clientId), ['a']);
});

test('a comment being edited stays when another tab deleted it, until its save is answered', () => {
  const shown = [comment('a', 'A', at(1)), comment('b', 'B', at(2)), comment('c', 'C', at(3))];
  const loaded = [comment('a', 'A', at(1)), comment('c', 'C', at(3))];
  assert.deepEqual(mergeLoaded(loaded, shown, none, new Set(['b'])).map(item => item.clientId), ['a', 'b', 'c'], 'it keeps its place, so its editor does not move');
  assert.deepEqual(mergeLoaded(loaded, shown, none, none).map(item => item.clientId), ['a', 'c'], 'with nothing open on it, it leaves');
  // One that the server still lists takes the server's text: the editor holds the reviewer's.
  assert.deepEqual(mergeLoaded([comment('b', 'B from another tab', at(2))], shown, none, new Set(['b'])).map(item => item.body), ['B from another tab']);
});

const versions = (count: number): ShareGuestVersion[] => Array.from({ length: count }, (_, index) => ({
  version: index + 1, createdAt: `2026-12-${String(18 + index).padStart(2, '0')}T12:00:00.000Z`, pdf: { byteSize: 1000, pageCount: 10 },
}));

test('a link opens on its newest version, and its menu offers every version', () => {
  assert.equal(latestVersion([]), null, 'no version until the first upload has finished');
  assert.equal(latestVersion(versions(1)), 1);
  assert.equal(latestVersion(versions(3)), 3);

  const offered = versionOptions(versions(3));
  assert.deepEqual(offered.map(option => option.version), [3, 2, 1], 'newest first');
  assert.deepEqual(offered.map(option => option.latest), [true, false, false]);
  assert.deepEqual(offered.map(option => option.createdAt.slice(0, 10)), ['2026-12-20', '2026-12-19', '2026-12-18']);
  assert.equal(versionOptions(versions(1)).length, 1, 'one version is nothing to choose from');

  assert.match(formatWhen('2026-12-20T12:00:00.000Z'), /^Dec 2[01], 2026$/);
  assert.match(formatWhen('2026-12-20T12:00:00.000Z', true), /^Dec 2[01], 2026, \d{1,2}:00\s[AP]M$/);
  assert.equal(formatWhen('not a time'), '');
});

test('a comment shows at its mark, at its placement, or under other versions', () => {
  const placement = { version: 2, page: 4, rect: [0.2, 0.5, 0.6, 0.55] as [number, number, number, number], rects: [[0.2, 0.5, 0.6, 0.55] as [number, number, number, number]] };
  const made = comment('made', 'Made on version 2', { version: 2, page: 1 });
  const carried = comment('carried', 'Made on version 1, placed on 2', { version: 1, page: 3, placements: [placement] });
  const lost = comment('lost', 'Made on version 1, not found on 2', { version: 1 });

  assert.deepEqual(placeOn(made, 2), { page: 1, rect: made.rect, rects: made.rects, from: null });
  assert.deepEqual(placeOn(carried, 2), { page: 4, rect: placement.rect, rects: placement.rects, from: 1 }, 'where the author\'s Papilot placed it, and where it comes from');
  assert.equal(placeOn(lost, 2), null);
  assert.equal(placeOn(made, 1), null, 'a comment made on a later version has no place on an earlier one');
  assert.deepEqual(placeOn(carried, 1), { page: 3, rect: carried.rect, rects: carried.rects, from: null }, 'on its own version it is at its own mark');

  // On version 2: the two with a place are marked on its pages and numbered first, in the list's order.
  const onTwo = commentsOn([lost, carried, made], 2);
  assert.deepEqual(onTwo.here.map(item => [item.comment.clientId, item.number]), [['carried', 1], ['made', 2]]);
  assert.deepEqual(onTwo.elsewhere.map(item => [item.comment.clientId, item.number, item.place]), [['lost', 3, null]]);
  // On version 1 the same comments group the other way.
  const onOne = commentsOn([lost, carried, made], 1);
  assert.deepEqual(onOne.here.map(item => item.comment.clientId), ['lost', 'carried']);
  assert.deepEqual(onOne.elsewhere.map(item => [item.comment.clientId, item.number]), [['made', 3]]);
  assert.deepEqual(commentsOn([], 1), { here: [], elsewhere: [] });

  // The mark on the page is at the placement; the comment's own mark is what a save sends.
  const note = commentToAnnotation(carried, placeOn(carried, 2)!);
  assert.deepEqual([note.page, note.rect, note.rects], [4, placement.rect, placement.rects]);
  assert.deepEqual([markOf(carried).version, markOf(carried).page], [1, 3]);
});

test('what the author does not have is counted, and a send leaves nothing of it', () => {
  const fresh = comment('new', 'Never sent');
  const edited = comment('edited', 'Changed since it was sent', { sentAt: '2026-12-20T10:00:00.000Z', pending: true });
  const sent = comment('sent', 'As the author has it', { sentAt: '2026-12-20T10:00:00.000Z', pending: false });
  assert.deepEqual([fresh, edited, sent].map(sendState), ['new', 'edited', 'sent']);

  assert.equal(unsentCount([fresh, edited, sent], 0), 2);
  assert.equal(unsentCount([sent], 0), 0);
  assert.equal(unsentCount([sent], 2), 2, 'a deletion the author has not received is delivered by a send too');
  assert.equal(unsentCount([fresh, sent], 1), 2);

  const after = afterSend([fresh, edited, sent], '2026-12-21T09:00:00.000Z');
  assert.deepEqual(after.map(sendState), ['sent', 'sent', 'sent']);
  assert.deepEqual(after.map(item => item.sentAt), ['2026-12-21T09:00:00.000Z', '2026-12-21T09:00:00.000Z', '2026-12-20T10:00:00.000Z'], 'a comment the author had already keeps its time');
  assert.equal(after[2], sent);
  assert.equal(unsentCount(after, 0), 0);
  // Nothing was pending on the service (another tab sent): the comments are the author's, with the times they had.
  assert.deepEqual(afterSend([edited], null).map(item => [item.pending, item.sentAt]), [[false, '2026-12-20T10:00:00.000Z']]);
});

test('comments that were never sent are kept as text when the link ends', () => {
  const list = [
    comment('a', 'Tighten this.', { page: 2, quote: 'two\nlines' }),
    comment('b', 'As the author has it', { pending: false, sentAt: '2026-12-20T10:00:00.000Z' }),
    comment('c', 'Note without a quote', { kind: 'point', page: 0, quote: '', version: 2 }),
    comment('d', '', { kind: 'delete', page: 4, quote: 'struck out' }),
    comment('e', 'instead', { kind: 'delete', page: 4, quote: 'replaced' }),
  ];
  assert.equal(unsentText(list, false), [
    'Page 3\n> two\n> lines\nTighten this.',
    'Page 1\nNote without a quote',
    'Page 5\n> struck out\nDelete this text',
    'Page 5\n> replaced\nReplace with: instead',
  ].join('\n\n'));
  assert.equal(unsentText(list.slice(0, 3), true), 'Version 1 · Page 3\n> two\n> lines\nTighten this.\n\nVersion 2 · Page 1\nNote without a quote', 'a paper with several versions names each comment\'s');
  assert.equal(unsentText([list[1]], false), '');
});

/** Answers `fetch` from a list of responses and records each request. */
function useFetch(...answers: (Response | Error)[]) {
  const requests: { url: string; method: string; headers: Record<string, string>; body: unknown }[] = [];
  setGlobal('fetch', {
    value: async (url: string, init: RequestInit = {}) => {
      requests.push({ url, method: init.method ?? 'GET', headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(String(init.body)) : undefined });
      const answer = answers.shift();
      if (!answer) throw new Error(`unexpected request ${url}`);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  });
  return requests;
}
const guest = { participantToken: 'participant-token' };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
const failure = (status: number, code: string) => json(status, { error: `Failed with ${code}`, code });

test('an error answer is named by the service\'s code, or by its status', async () => {
  const envelope = await errorFromResponse(failure(409, 'deleted'));
  assert.ok(envelope instanceof ShareApiError);
  assert.deepEqual([envelope.status, envelope.code, envelope.message], [409, 'deleted', 'Failed with deleted']);
  for (const code of ['revoked', 'expired']) assert.equal((await errorFromResponse(failure(410, code))).code, code);
  assert.equal((await errorFromResponse(failure(429, 'quota_exceeded'))).code, 'quota_exceeded', 'the code, not the status, tells a quota from a rate limit');

  // An answer without the envelope, such as a proxy's.
  assert.equal((await errorFromResponse(new Response('Not found', { status: 404 }))).code, 'not_found');
  assert.equal((await errorFromResponse(new Response('', { status: 429 }))).code, 'rate_limited');
  assert.equal((await errorFromResponse(new Response('', { status: 413 }))).code, 'too_large');
  assert.equal((await errorFromResponse(new Response('<html>Bad gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } }))).code, 'unknown');
  assert.equal((await errorFromResponse(new Response('{', { status: 500, headers: { 'Content-Type': 'application/json' } }))).code, 'unknown');
  assert.equal((await errorFromResponse(new Response('', { status: 500 }))).message, 'Request failed (500)');
});

test('requests carry the tokens in headers only, and a request without an answer is a network failure', async () => {
  const mark = markOf(comment('c1', 'Saved'));
  const requests = useFetch(json(201, comment('c1', 'Saved')), new Response(null, { status: 204 }), new TypeError('Failed to fetch'));
  assert.equal((await putComment('link-token', guest, 'c1', mark)).body, 'Saved');
  await deleteComment('link-token', guest, 'c1');
  await assert.rejects(fetchShare('link-token'), { code: 'network', status: 0 });

  assert.deepEqual(requests.map(request => `${request.method} ${request.url}`), ['PUT /api/s/comments/c1', 'DELETE /api/s/comments/c1', 'GET /api/s/share']);
  assert.deepEqual(requests[0].body, mark);
  assert.equal(requests[0].headers[SHARE_HEADER_LINK], 'link-token');
  assert.equal(requests[0].headers[SHARE_HEADER_PARTICIPANT], 'participant-token');
  assert.equal(SHARE_HEADER_PARTICIPANT in requests[2].headers, false, 'the link alone opens the share');
  for (const request of requests) assert.doesNotMatch(request.url, /token/, 'no token in a path or query');
});

test('a request that gets no answer in time fails as a network failure, except the PDF download', async t => {
  // The time is up as soon as it is asked for, and the service never answers.
  const timeout = t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort(new DOMException('The operation timed out.', 'TimeoutError')));
  const signals: (AbortSignal | undefined)[] = [];
  setGlobal('fetch', {
    value: (_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const signal = init.signal ?? undefined;
      signals.push(signal);
      if (signal?.aborted) reject(signal.reason);
      else signal?.addEventListener('abort', () => reject(signal.reason));
    }),
  });
  await assert.rejects(putComment('link-token', guest, 'c1', markOf(comment('c1', 'Saved'))), { code: 'network', status: 0 });
  await assert.rejects(listComments('link-token', guest), { code: 'network', status: 0 });
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments), [[30_000], [30_000]]);

  // A request the viewer can also cancel stops for either reason: its own abort, or the time being up.
  const opening = new AbortController();
  await assert.rejects(fetchShare('link-token', opening.signal), { code: 'network', status: 0 });
  timeout.mock.mockImplementation(() => new AbortController().signal);
  const cancelled = fetchShare('link-token', opening.signal);
  opening.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });

  // The PDF takes as long as it takes, and still stops when the viewer leaves the paper.
  const leaving = new AbortController();
  const download = fetchPdf('link-token', 1, leaving.signal);
  assert.equal(timeout.mock.callCount(), 4);
  assert.equal(signals[4], leaving.signal);
  leaving.abort();
  await assert.rejects(download, { name: 'AbortError' });
});

test('the link check tells a dead link from a failed check', async () => {
  useFetch(json(200, { shareId: 'shr_1' }), failure(404, 'not_found'), failure(410, 'revoked'), failure(410, 'expired'), failure(500, 'invalid_request'), new TypeError('offline'));
  assert.equal(await linkState('t'), 'live');
  assert.equal(await linkState('t'), 'invalid');
  assert.equal(await linkState('t'), 'revoked');
  assert.equal(await linkState('t'), 'expired');
  await assert.rejects(linkState('t'), { code: 'invalid_request' }, 'a server error says nothing about the link');
  await assert.rejects(linkState('t'), { code: 'network' });
});

test('the comment list is read page by page, with the reviewer\'s name', async () => {
  const participant = { participantId: 'prt_1', displayName: 'Ada' };
  const requests = useFetch(
    json(200, { participant, comments: [comment('a', 'A')], unsentDeletions: 2, next: 'cmt_a' }),
    json(200, { participant, comments: [comment('b', 'B')], unsentDeletions: 2, next: null }),
  );
  const listed = await listComments('link-token', guest);
  assert.deepEqual(listed.comments.map(item => item.clientId), ['a', 'b']);
  assert.deepEqual(listed.participant, participant);
  assert.equal(listed.unsentDeletions, 2);
  assert.deepEqual(requests.map(request => request.url), [`/api/s/comments?limit=${SHARE_LIMITS.pageSize}`, `/api/s/comments?limit=${SHARE_LIMITS.pageSize}&after=cmt_a`]);

  // A cursor that repeats ends the walk instead of looping.
  useFetch(json(200, { participant, comments: [comment('a', 'A')], unsentDeletions: 0, next: 'cmt_a' }), json(200, { participant, comments: [], unsentDeletions: 0, next: 'cmt_a' }));
  assert.equal((await listComments('link-token', guest)).comments.length, 1);
});

test('undo saves a comment the author has as itself, and writes any other as a new comment', async () => {
  const id = 'a3f1c2d4-0b5e-4f6a-8c7d-9e0f1a2b3c4d';
  const again = await nextClientId(id, 'undo');
  const sent = comment(id, 'Cite the earlier system.', { version: 2, sentAt: '2026-12-21T09:00:00.000Z', pending: false, placements: [{ version: 3, page: 0, rect: [0.1, 0.2, 0.3, 0.4], rects: [] }] });
  const unsent = comment(id, 'Cite the earlier system.', { version: 2 });
  // What the page does with a deleted comment when Undo is pressed.
  const undo = async (deleted: ShareGuestComment) => putCommentFollowing('link-token', guest, await undoClientId(deleted), markOf(deleted), 'undo');
  const requests = useFetch(
    json(200, sent),
    failure(409, 'deleted'), json(201, comment(again, 'Cite the earlier system.', { version: 2 })),
    json(201, comment(again, 'Cite the earlier system.', { version: 2 })),
    failure(409, 'deleted'),
    failure(409, 'deleted'), failure(503, 'unknown'),
  );

  // The author has it, and its deletion is not sent: the service takes the deletion back. One request, for the comment
  // itself, which returns with its placements and nothing to send.
  const back = await undo(sent);
  assert.deepEqual([back.clientId, back.pending, back.placements.length], [id, false, 1]);
  // Its deletion was sent in between, here or in another tab: the service keeps it deleted, and the text is written as a
  // new comment.
  assert.equal((await undo(sent)).clientId, again);
  // The author never had it: no request is spent on the old one.
  assert.equal((await undo(unsent)).clientId, again);
  assert.deepEqual(requests.map(request => `${request.method} ${request.url}`), [
    `PUT /api/s/comments/${id}`,
    `PUT /api/s/comments/${id}`, `PUT /api/s/comments/${again}`,
    `PUT /api/s/comments/${again}`,
  ]);
  // Each request carries the comment's own mark and version, as any save does.
  for (const request of requests) assert.deepEqual(request.body, markOf(sent));

  // The page can stop following (another paper was opened meanwhile), and any other failure is the save's own.
  const followed: string[] = [];
  await assert.rejects(putCommentFollowing('link-token', guest, id, markOf(sent), 'undo', next => { followed.push(next); return false; }), { code: 'deleted' });
  assert.deepEqual(followed, [again]);
  await assert.rejects(putCommentFollowing('link-token', guest, id, markOf(sent), 'edit'), { code: 'unknown' });
  assert.equal(requests.at(-1)?.url, `/api/s/comments/${await nextClientId(id, 'edit')}`, 'an edit follows under another id than an undo');
});

test('a version\'s PDF is asked for by its number, a save names its version, and a send posts as the reviewer', async () => {
  const requests = useFetch(
    new Response(new Uint8Array([37, 80, 68, 70]), { status: 200 }),
    failure(404, 'not_found'),
    json(201, comment('c1', 'Saved', { version: 2 })),
    json(200, { sentAt: '2026-12-21T09:00:00.000Z', changes: 3 }),
    json(200, { sentAt: null, changes: 0 }),
    failure(410, 'expired'),
  );
  assert.deepEqual([...await fetchPdf('link-token', 2)], [37, 80, 68, 70]);
  await assert.rejects(fetchPdf('link-token', 9), { code: 'not_found' }, 'a version the share does not have');
  await putComment('link-token', guest, 'c1', markOf(comment('c1', 'Saved', { version: 2 })));
  assert.deepEqual(await sendComments('link-token', guest), { sentAt: '2026-12-21T09:00:00.000Z', changes: 3 });
  assert.deepEqual(await sendComments('link-token', { sessionToken: 'session-1' }), { sentAt: null, changes: 0 }, 'with nothing to deliver, sending again is safe');
  await assert.rejects(sendComments('link-token', guest), { code: 'expired' });

  assert.deepEqual(requests.map(request => `${request.method} ${request.url}`), [
    'GET /api/s/pdf?version=2', 'GET /api/s/pdf?version=9', 'PUT /api/s/comments/c1', 'POST /api/s/send', 'POST /api/s/send', 'POST /api/s/send',
  ]);
  assert.equal((requests[2].body as { version: number }).version, 2);
  assert.equal(requests[3].body, undefined, 'a send says nothing but who sends');
  assert.deepEqual([SHARE_HEADER_LINK, SHARE_HEADER_PARTICIPANT, SHARE_HEADER_ACCOUNT].map(name => requests[3].headers[name] ?? null), ['link-token', 'participant-token', null]);
  assert.deepEqual([SHARE_HEADER_LINK, SHARE_HEADER_PARTICIPANT, SHARE_HEADER_ACCOUNT].map(name => requests[4].headers[name] ?? null), ['link-token', null, 'session-1']);
});

/** The tab's sessionStorage, in memory. */
function useTabStorage() {
  const items = new Map<string, string>();
  setGlobal('sessionStorage', {
    value: {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => { items.set(key, String(value)); },
      removeItem: (key: string) => { items.delete(key); },
    },
  });
  return items;
}

/** The page at an address, as far as coming back from signing in reads and rewrites it. `address()` is where it is now. */
function usePage(href: string) {
  let url = new URL(href);
  let rewrites = 0;
  setGlobal('window', {
    value: {
      location: { get pathname() { return url.pathname; }, get search() { return url.search; }, get hash() { return url.hash; } },
      history: { replaceState: (_state: unknown, _unused: string, next: string) => { url = new URL(next, url); rewrites += 1; } },
    },
  });
  return { address: () => `${url.pathname}${url.search}${url.hash}`, rewrites: () => rewrites };
}

const LINK = 'Xk3_aB9cD0eF1gH2iJ3kL4';
const OTHER_LINK = 'Zz9_aB9cD0eF1gH2iJ3kL4';
const pending = { clientId: '0b0d6f0e-6f0b-4d53-9a55-0f6f2f6f8a11', mark: markOf(comment('c1', 'Written before signing in')) };
const trip = { state: 'state-1', verifier: 'verifier-1', linkToken: LINK };

test('coming back from signing in gives the code with the trip the tab left with, once', () => {
  const items = useTabStorage();
  let page = usePage('https://share.papilot.ai/?code=code-1&state=state-1');
  assert.equal(writeSignInTrip({ ...trip, pending }), true);
  assert.deepEqual(takeSignInArrival(), { code: 'code-1', verifier: 'verifier-1', failed: false, pending });
  assert.equal(page.address(), `/#${LINK}`, 'the link is back in the address and the answer is out of it');
  // The trip is used once: its secrets are gone. What is left names the paper, and holds the comment until the page
  // has saved it: the paper may fail to load on the way back, and a page loaded again then still has the comment.
  const kept = () => [...items.values()].map(value => JSON.parse(value));
  assert.deepEqual(kept(), [{ linkToken: LINK, pending }]);
  assert.deepEqual(takeSignInArrival(), { code: null, verifier: '', failed: false, pending }, 'a reload brings the comment and no code');
  // The provider answers again before that (Back to its page after signing in, which sends the browser on): nothing
  // is exchanged, the comment still waits, and the tab shows its paper rather than a page without a link.
  page = usePage('https://share.papilot.ai/?code=code-2&state=state-1');
  assert.deepEqual(takeSignInArrival(), { code: null, verifier: '', failed: false, pending });
  assert.equal(page.address(), `/#${LINK}`);
  // The page saved the comment: nothing is brought again, by a reload or by the provider's answer.
  keepSignInTripComment(pending.clientId);
  assert.deepEqual(kept(), [{ linkToken: LINK }]);
  page = usePage(`https://share.papilot.ai/#${LINK}`);
  assert.equal(takeSignInArrival(), null);
  page = usePage('https://share.papilot.ai/?code=code-2&state=state-1');
  assert.equal(takeSignInArrival(), null);
  assert.equal(page.address(), `/#${LINK}`);
  // On the page without a link and without an answer, the tab has left that paper.
  page = usePage('https://share.papilot.ai/');
  assert.equal(takeSignInArrival(), null);
  assert.equal(items.size, 0);
  assert.equal(page.rewrites(), 0);
});

test('an answer that is not the one the tab asked for is not a code', () => {
  const items = useTabStorage();
  const kept = () => [...items.values()].map(value => JSON.parse(value));
  // Another state: the code was not issued for this tab's request. It ends the trip all the same.
  let page = usePage('https://share.papilot.ai/?code=code-1&state=another');
  writeSignInTrip({ ...trip, pending });
  assert.deepEqual(takeSignInArrival(), { code: null, verifier: 'verifier-1', failed: true, pending });
  assert.equal(page.address(), `/#${LINK}`);
  assert.deepEqual(kept(), [{ linkToken: LINK, pending }]);

  // The provider refused.
  usePage('https://share.papilot.ai/?error=access_denied&state=state-1');
  writeSignInTrip(trip);
  assert.deepEqual(takeSignInArrival(), { code: null, verifier: 'verifier-1', failed: true });

  // Back from the provider's page without an answer: nothing failed, and the comment is still the reviewer's.
  page = usePage(`https://share.papilot.ai/#${LINK}`);
  writeSignInTrip({ ...trip, pending });
  assert.deepEqual(takeSignInArrival(), { code: null, verifier: 'verifier-1', failed: false, pending });
  assert.equal(page.address(), `/#${LINK}`);
  assert.equal(page.rewrites(), 0);
  // The provider's page is one Forward away, so the trip stays for its answer, and the comment with it until the
  // page says it stays there: a reload brings it again, and so does the answer.
  assert.deepEqual(kept(), [{ ...trip, pending }]);
  assert.deepEqual(takeSignInArrival(), { code: null, verifier: 'verifier-1', failed: false, pending });
  usePage('https://share.papilot.ai/?code=code-1&state=state-1');
  assert.deepEqual(takeSignInArrival(), { code: 'code-1', verifier: 'verifier-1', failed: false, pending });
  assert.deepEqual(kept(), [{ linkToken: LINK, pending }]);
});

test('a comment that stays on the page no longer travels with the trip', () => {
  const items = useTabStorage();
  const kept = () => [...items.values()].map(value => JSON.parse(value));
  // Nothing stored, a trip without a comment, and one whose answer came: nothing to keep back.
  keepSignInTripComment(pending.clientId);
  assert.equal(items.size, 0);
  for (const stored of [trip, { linkToken: LINK }]) {
    writeSignInTrip(stored);
    keepSignInTripComment(pending.clientId);
    assert.deepEqual(kept(), [stored]);
  }
  // A trip whose answer came holds the comment until the page has saved it or let it go. What becomes of another
  // comment (one that waited in its banner while this one left) does not take this one off.
  writeSignInTrip({ linkToken: LINK, pending });
  keepSignInTripComment('another-comment');
  assert.deepEqual(kept(), [{ linkToken: LINK, pending }]);
  keepSignInTripComment(pending.clientId);
  assert.deepEqual(kept(), [{ linkToken: LINK }]);
  // The navigation was stopped and the reviewer saved the comment here, under a name. A reload must not save the
  // text it had then over what it is now; an answer that still comes signs them in.
  writeSignInTrip({ ...trip, pending });
  keepSignInTripComment(pending.clientId);
  assert.deepEqual(kept(), [trip]);
  usePage(`https://share.papilot.ai/#${LINK}`);
  assert.deepEqual(takeSignInArrival(), { code: null, verifier: 'verifier-1', failed: false });
  usePage('https://share.papilot.ai/?code=code-1&state=state-1');
  assert.deepEqual(takeSignInArrival(), { code: 'code-1', verifier: 'verifier-1', failed: false });
});

test('a code in a link the tab did not leave for is dropped unread', () => {
  const items = useTabStorage();
  // No trip: someone else's code, sent as a link to sign the reader in as them.
  let page = usePage(`https://share.papilot.ai/?code=theirs&state=theirs#${LINK}`);
  assert.equal(takeSignInArrival(), null);
  assert.equal(page.address(), `/#${LINK}`);

  // A plain link is left alone.
  page = usePage(`https://share.papilot.ai/#${LINK}`);
  assert.equal(takeSignInArrival(), null);
  assert.equal(page.rewrites(), 0);

  // The tab opened another paper since it left: the trip was for the one before.
  page = usePage(`https://share.papilot.ai/?code=code-1&state=state-1#${OTHER_LINK}`);
  writeSignInTrip({ ...trip, pending });
  assert.equal(takeSignInArrival(), null);
  assert.equal(page.address(), `/#${OTHER_LINK}`);
  assert.equal(items.size, 0);
});

test('a stored trip that is damaged is no trip, and a damaged comment in it is left behind', () => {
  const items = useTabStorage();
  for (const raw of ['{', 'null', '[]', JSON.stringify({ state: 'state-1', verifier: 'verifier-1' }), JSON.stringify({ ...trip, linkToken: 'not a token!' })]) {
    const page = usePage('https://share.papilot.ai/?code=code-1&state=state-1');
    items.set(SIGN_IN_STORAGE_KEY, raw);
    assert.equal(takeSignInArrival(), null, raw);
    assert.equal(items.size, 0);
    assert.equal(page.address(), '/');
  }
  // Without both secrets it is a trip whose answer came: it names its paper and exchanges nothing.
  for (const raw of [JSON.stringify({ state: 'state-1', linkToken: LINK }), JSON.stringify({ ...trip, state: '' }), JSON.stringify({ ...trip, verifier: 7 })]) {
    const page = usePage('https://share.papilot.ai/?code=code-1&state=state-1');
    items.set(SIGN_IN_STORAGE_KEY, raw);
    assert.equal(takeSignInArrival(), null, raw);
    assert.equal(page.address(), `/#${LINK}`);
  }
  const { version: _version, ...unversioned } = pending.mark;
  for (const damaged of [
    { clientId: '', mark: pending.mark }, { clientId: 'c1' }, { clientId: 'c1', mark: { ...pending.mark, rect: [0, 0, 1] } }, { clientId: 'c1', mark: { ...pending.mark, kind: 'other' } },
    { clientId: 'c1', mark: { ...pending.mark, body: 7 } },
    // A comment is on a version of the paper: one that names none, or nothing that could be one, cannot be saved.
    { clientId: 'c1', mark: unversioned }, { clientId: 'c1', mark: { ...pending.mark, version: 0 } }, { clientId: 'c1', mark: { ...pending.mark, version: '1' } },
  ]) {
    usePage('https://share.papilot.ai/?code=code-1&state=state-1');
    items.set(SIGN_IN_STORAGE_KEY, JSON.stringify({ ...trip, pending: damaged }));
    assert.deepEqual(takeSignInArrival(), { code: 'code-1', verifier: 'verifier-1', failed: false }, JSON.stringify(damaged));
  }
});

test('a tab that keeps nothing is not sent to sign in', () => {
  setGlobal('sessionStorage', { get: () => { throw new DOMException('The operation is insecure.', 'SecurityError'); } });
  usePage('https://share.papilot.ai/?code=code-1&state=state-1');
  assert.equal(writeSignInTrip(trip), false);
  assert.equal(takeSignInArrival(), null);
});

test('the sign-in address is the provider\'s parsed address with the PKCE request, and nothing else is one', async () => {
  // RFC 7636, appendix B.
  assert.equal(await pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  assert.match(randomSecret(32), /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(randomSecret(32), randomSecret(32));

  const signIn = { authorizeUrl: 'https://clerk.papilot.ai/oauth/authorize?prompt=login#ignored', clientId: 'client-1', scope: SHARE_SIGN_IN_SCOPE };
  const url = new URL((await signInUrl(signIn, { state: 'state-1', verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk' }, 'https://share.papilot.ai'))!);
  assert.equal(`${url.origin}${url.pathname}${url.hash}`, 'https://clerk.papilot.ai/oauth/authorize');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    prompt: 'login',
    response_type: 'code',
    client_id: 'client-1',
    redirect_uri: 'https://share.papilot.ai/',
    scope: 'openid profile email',
    state: 'state-1',
    code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    code_challenge_method: 'S256',
  });
  assert.doesNotMatch(url.href, /dBjftJeZ4CVP/, 'the verifier stays in the tab');

  const to = (authorizeUrl: string) => signInUrl({ ...signIn, authorizeUrl }, { state: 's', verifier: 'v' }, 'http://127.0.0.1:8791');
  for (const local of ['http://127.0.0.1:8791/dev/idp/oauth/authorize', 'http://localhost:8791/authorize', 'http://[::1]:8791/authorize']) assert.ok(await to(local), local);
  for (const refused of ['http://clerk.papilot.ai/oauth/authorize', 'http://127.0.0.1.example.org/authorize', 'javascript:alert(1)', 'data:text/html,sign-in', '/oauth/authorize', 'not an address', '']) {
    assert.equal(await to(refused), null, refused);
  }
});

test('the account is stored with its session, and a damaged entry reads as signed out', () => {
  const items = useStorage();
  assert.equal(readAccount(), null);
  const account = { sessionToken: 'session-1', name: 'Ada Lovelace', email: 'ada@example.org' };
  assert.equal(writeAccount(account), true);
  assert.deepEqual(readAccount(), account);
  assert.deepEqual([...items.keys()], [ACCOUNT_STORAGE_KEY]);
  // An account without a verified address, and an address that is not one.
  writeAccount({ ...account, email: null });
  assert.deepEqual(readAccount(), { ...account, email: null });
  items.set(ACCOUNT_STORAGE_KEY, JSON.stringify({ ...account, email: 'not an address' }));
  assert.deepEqual(readAccount(), { ...account, email: null });
  for (const raw of ['{', 'null', '"session-1"', JSON.stringify({ name: 'Ada' }), JSON.stringify({ sessionToken: '', name: 'Ada' }), JSON.stringify({ sessionToken: 'session-1' })]) {
    items.set(ACCOUNT_STORAGE_KEY, raw);
    assert.equal(readAccount(), null, raw);
  }
  writeAccount(account);
  clearAccount();
  assert.equal(readAccount(), null);
  assert.equal(items.size, 0);

  assert.equal(signInHintDismissed(), false);
  dismissSignInHint();
  assert.equal(signInHintDismissed(), true);
  assert.deepEqual([...items.keys()], [SIGN_IN_HINT_STORAGE_KEY]);
});

test('an account\'s requests carry its session in a header, beside the link and never in place of it', async () => {
  const participant = { participantId: 'prt_1', displayName: 'Ada' };
  const account = { name: 'Ada Lovelace', email: 'ada@example.org' };
  const requests = useFetch(
    json(201, participant),
    json(200, { participant }),
    json(200, { participant: null }),
    json(200, participant),
    json(200, { participant: null, comments: [], unsentDeletions: 0, next: null }),
    json(200, { signIn: null, account }),
    json(200, { signIn: null, account: null }),
    json(201, { sessionToken: 'session-1', account }),
    new Response(null, { status: 204 }),
    failure(401, 'signed_out'),
    new Response('', { status: 401 }),
    failure(400, 'sign_in_failed'),
  );
  const session = { sessionToken: 'session-1' };
  assert.deepEqual(await createParticipant('link-token', 'Ada', 'session-1'), participant);
  assert.deepEqual(await claimParticipant('link-token', 'session-1', 'participant-token'), { participant });
  assert.deepEqual(await claimParticipant('link-token', 'session-1'), { participant: null });
  assert.deepEqual(await renameParticipant('link-token', session, 'Ada'), participant);
  assert.deepEqual(await listComments('link-token', session), { participant: null, comments: [], unsentDeletions: 0 });
  assert.deepEqual((await fetchAccount('session-1')).account, account);
  assert.equal((await fetchAccount()).account, null);
  assert.equal((await createSession('code-1', 'verifier-1')).sessionToken, 'session-1');
  await deleteSession('session-1');
  await assert.rejects(putComment('link-token', session, 'c1', markOf(comment('c1', 'Saved'))), { code: 'signed_out', status: 401 });
  await assert.rejects(listComments('link-token', session), { code: 'signed_out' }, 'named by the status when the answer has no envelope');
  await assert.rejects(createSession('code-1', 'verifier-1'), { code: 'sign_in_failed' });

  assert.deepEqual(requests.slice(0, 9).map(request => `${request.method} ${request.url}`), [
    'POST /api/s/participants', 'POST /api/s/participants/claim', 'POST /api/s/participants/claim', 'PATCH /api/s/participants/me',
    `GET /api/s/comments?limit=${SHARE_LIMITS.pageSize}`, 'GET /api/account', 'GET /api/account', 'POST /api/account/session', 'DELETE /api/account/session',
  ]);
  const headers = (index: number) => [SHARE_HEADER_LINK, SHARE_HEADER_PARTICIPANT, SHARE_HEADER_ACCOUNT].map(name => requests[index].headers[name] ?? null);
  assert.deepEqual(headers(0), ['link-token', null, 'session-1'], 'joining as the account');
  assert.deepEqual(headers(1), ['link-token', 'participant-token', 'session-1'], 'handing the guest over names both');
  assert.deepEqual(headers(2), ['link-token', null, 'session-1']);
  assert.deepEqual(headers(4), ['link-token', null, 'session-1']);
  assert.deepEqual(headers(5), [null, null, 'session-1'], 'the account is asked about without a link');
  assert.deepEqual(headers(6), [null, null, null]);
  assert.deepEqual(headers(7), [null, null, null], 'a session is made from the code alone');
  assert.deepEqual(requests[7].body, { code: 'code-1', verifier: 'verifier-1' });
  assert.deepEqual(headers(8), [null, null, 'session-1']);
  for (const request of requests) assert.doesNotMatch(request.url, /session-1|code-1|verifier-1|token/, 'no secret in a path or query');
});
