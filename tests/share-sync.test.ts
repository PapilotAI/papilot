import assert from 'node:assert/strict';
import test from 'node:test';
import { FakeReviewer, FakeShareServer } from './fixtures/share-server.ts';
import { latexAvailable, sharePaper } from './fixtures/share-paper.ts';
import { SHARE_LIMITS } from '../src/share-contract.ts';
import type { PaperShare, PaperShares } from '../src/shared.ts';

const skip = !latexAvailable && 'needs latexmk and pdflatex';
type Paper = Awaited<ReturnType<typeof sharePaper>>;

async function shared(paper: Paper) {
  const built = await paper.build();
  const created = await paper.request('POST', '/api/projects/paper/shares', { ...built, title: 'Draft' });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const share = created.body as PaperShare;
  const rects = {
    zebra: await paper.wordRect(built.buildKey, 'zebra'),
    final: await paper.wordRect(built.buildKey, 'final'),
    closes: await paper.wordRect(built.buildKey, 'closes'),
    compiled: await paper.wordRect(built.buildKey, 'compiled'),
  };
  const reviewer = (name: string) => new FakeReviewer(paper.server, FakeShareServer.token(share.linkUrl!)).join(name);
  /** The workspace's pull: what it reports, after checking that nothing failed. */
  const sync = async () => {
    const result = await paper.request('POST', '/api/projects/paper/shares/sync');
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.failed, 0, JSON.stringify(result.body));
    return result.body as { synced: number; failed: number; changes: number };
  };
  const notes = () => paper.store.annotations('paper', true).filter(note => note.share?.shareId === share.shareId);
  const commentId = (clientId: string) => [...paper.server.shares.get(share.shareId)!.comments].find(c => c.clientId === clientId)!.commentId;
  /** The notes of one comment, oldest first. */
  const notesOf = (clientId: string) => notes().filter(item => item.share?.commentId === commentId(clientId));
  const row = (clientId: string) => paper.store.db.prepare('SELECT * FROM share_link_notes WHERE share_id=? AND comment_id=?').get(share.shareId, commentId(clientId)) as { annotation_id: string | null; seq: number; body: string } | undefined;
  const listed = async () => (await paper.request('GET', '/api/projects/paper/shares')).body as PaperShares;
  const cursor = () => (paper.store.db.prepare('SELECT cursor FROM share_links WHERE share_id=?').get(share.shareId) as { cursor: number }).cursor;
  const replay = () => { paper.store.db.prepare('UPDATE share_links SET cursor=0 WHERE share_id=?').run(share.shareId); };
  return { built, share, rects, reviewer, sync, notes, notesOf, row, listed, cursor, replay };
}

test('pulling reviewer comments imports each once, and an edit, deletion or rename changes only notes that are still the reviewer\'s', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper();
  try {
    const s = await shared(paper);
    const ada = await s.reviewer('Ada\nLovelace'), ben = await s.reviewer('Ben');
    const c1 = await ada.comment({ page: 0, rect: s.rects.zebra, body: 'Drop the zebra.' });
    const c2 = await ada.comment({ page: 0, rect: s.rects.final, body: 'Shorten this.' });
    const c3 = await ada.comment({ page: 0, rect: s.rects.closes, body: 'Region note', kind: 'point' });
    const c4 = await ben.comment({ page: 0, rect: s.rects.compiled, body: 'Oops' });
    // Ben deletes his only comment before the author's Papilot ever saw it.
    assert.equal((await ben.remove(c4.clientId)).status, 204);

    await s.sync();
    assert.equal(s.notes().length, 3);
    const [n1] = s.notesOf(c1.clientId);
    assert.equal(n1.comment, 'Drop the zebra.');
    assert.equal(n1.key, s.built.buildKey);
    assert.equal(n1.page, 0);
    assert.equal(n1.author?.name, 'Ada Lovelace', 'control characters and newlines leave display names');
    assert.equal(n1.author?.kind, 'guest');
    assert.deepEqual(n1.share, { shareId: s.share.shareId, commentId: n1.share!.commentId, participantId: ada.participantId });
    assert.deepEqual(n1.source?.lines, [3, 3]);
    assert.equal(s.notesOf(c3.clientId)[0].kind, 'point');
    // A comment first seen deleted creates nothing.
    assert.deepEqual(s.notesOf(c4.clientId), []);
    assert.equal(s.row(c4.clientId)?.annotation_id, null);

    // Pulling again, and replaying the whole window from the start, changes nothing.
    const before = JSON.stringify(s.notes());
    await s.sync();
    s.replay();
    await s.sync();
    assert.equal(JSON.stringify(s.notes()), before);

    // A note that still has the reviewer's text takes their edit, keeping its place and group.
    paper.store.saveAnnotation({ ...paper.store.annotation('paper', n1.id), rect: [0.1, 0.1, 0.2, 0.2], group: 'yellow' });
    assert.equal((await ada.edit(c1.clientId, 'Drop the zebra entirely.')).status, 200);
    await s.sync();
    const edited = paper.store.annotation('paper', n1.id);
    assert.equal(edited.comment, 'Drop the zebra entirely.');
    assert.deepEqual(edited.rect, [0.1, 0.1, 0.2, 0.2], 'geometry stays as re-anchoring left it');
    assert.equal(edited.group, 'yellow');
    assert.equal(s.notesOf(c1.clientId).length, 1);

    // A note the author rewrote keeps the author's text: the reviewer's new
    // text arrives as a new note at the same place.
    const [n2] = s.notesOf(c2.clientId);
    paper.store.saveAnnotation({ ...n2, comment: 'Shorten this. (I agree)' });
    assert.equal((await ada.edit(c2.clientId, 'Shorten this paragraph.')).status, 200);
    assert.deepEqual((await paper.request('POST', '/api/projects/paper/shares/sync')).body, { synced: 1, failed: 0, changes: 1 });
    assert.deepEqual((await paper.request('POST', '/api/projects/paper/shares/sync')).body, { synced: 1, failed: 0, changes: 0 });
    assert.equal(paper.store.annotation('paper', n2.id).comment, 'Shorten this. (I agree)');
    const [, n2b] = s.notesOf(c2.clientId);
    assert.equal(s.notesOf(c2.clientId).length, 2);
    assert.equal(n2b.comment, 'Shorten this paragraph.');
    assert.deepEqual([n2b.key, n2b.page, n2b.rect, n2b.quote, n2b.source], [n2.key, n2.page, n2.rect, n2.quote, n2.source]);
    assert.deepEqual(n2b.author, n2.author);
    // Later edits follow the new note.
    assert.equal((await ada.edit(c2.clientId, 'Cut this paragraph.')).status, 200);
    await s.sync();
    assert.equal(paper.store.annotation('paper', n2b.id).comment, 'Cut this paragraph.');
    assert.equal(paper.store.annotation('paper', n2.id).comment, 'Shorten this. (I agree)');
    assert.equal(s.notesOf(c2.clientId).length, 2);

    // A note sent to a task is never deleted by the reviewer.
    const [n3] = s.notesOf(c3.clientId);
    paper.store.saveAnnotation({ ...n3, taskId: 'task-1' });
    assert.equal((await ada.remove(c3.clientId)).status, 204);
    await s.sync();
    assert.equal(paper.store.annotation('paper', n3.id).deletedAt, undefined);

    // A note that is still the reviewer's goes when they delete the comment.
    assert.equal((await ada.remove(c1.clientId)).status, 204);
    await s.sync();
    assert.ok(paper.store.annotation('paper', n1.id).deletedAt);

    // A rename reaches that reviewer's notes, except one already sent.
    await ada.rename('Ada L.');
    await s.sync();
    assert.equal(paper.store.annotation('paper', n2.id).author?.name, 'Ada L.');
    assert.equal(paper.store.annotation('paper', n2b.id).author?.name, 'Ada L.');
    assert.equal(paper.store.annotation('paper', n3.id).author?.name, 'Ada Lovelace');
    // A deleted comment stays deleted even if a stale page replays it.
    s.replay();
    await s.sync();
    assert.ok(paper.store.annotation('paper', n1.id).deletedAt);
    assert.equal(s.notes().length, 4);
  } finally { await paper.close(); }
});

test('a note the author deleted stays deleted through the reviewer\'s edit, and the cursor advances page by page', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper({ pageSize: 2 });
  try {
    const s = await shared(paper);
    const ada = await s.reviewer('Ada');
    const made = [];
    for (const rect of [s.rects.zebra, s.rects.final, s.rects.closes]) made.push(await ada.comment({ page: 0, rect, body: 'Comment' }));
    // Pages of two changes: Ada joining (seq 1) and her first comment (2), then
    // the other two. The second page fails: the first stays applied.
    paper.server.fault('GET', /\/changes$/, 'fail', { skip: 1 });
    assert.deepEqual((await paper.request('POST', '/api/projects/paper/shares/sync')).body, { synced: 0, failed: 1, changes: 2 });
    assert.equal(s.cursor(), 2);
    assert.equal(s.notes().length, 1);
    await s.sync();
    assert.equal(s.cursor(), 4);
    assert.equal(s.notes().length, 3);

    // The author deletes a note; the reviewer's later edit does not bring it back.
    const [target] = s.notesOf(made[0].clientId);
    paper.store.deleteAnnotation('paper', target.id);
    assert.equal((await ada.edit(made[0].clientId, 'Changed')).status, 200);
    // The page fails once: nothing is applied and the cursor stays.
    paper.server.fault('GET', /\/changes$/, 'fail');
    assert.equal((await paper.request('POST', '/api/projects/paper/shares/sync')).body.failed, 1);
    assert.equal(s.cursor(), 4);
    assert.match((await s.listed()).shares[0].lastError || '', /busy/);
    await s.sync();
    assert.equal(s.cursor(), 5);
    assert.equal((await s.listed()).shares[0].lastError, null);
    assert.ok(paper.store.annotation('paper', target.id).deletedAt);
    assert.equal(paper.store.annotation('paper', target.id).comment, 'Comment');
    assert.equal(s.notes().length, 3, 'no note is added for a comment whose note the author deleted');

    // Restored, the note still has the reviewer's text and takes their next edit.
    paper.store.restoreAnnotation(paper.store.annotation('paper', target.id));
    assert.equal((await ada.edit(made[0].clientId, 'Changed again')).status, 200);
    await s.sync();
    assert.equal(paper.store.annotation('paper', target.id).comment, 'Changed again');
    assert.equal(s.notes().length, 3);
  } finally { await paper.close(); }
});

test('a reviewer who signs in shows their verified address on their notes, and comments moved to their account follow them', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper();
  try {
    const s = await shared(paper);
    // One person on two devices, as two guests, and another reviewer.
    const ada = await s.reviewer('Ada Lovelace'), phone = await s.reviewer('Ada (phone)'), ben = await s.reviewer('Ben');
    const c1 = await ada.comment({ page: 0, rect: s.rects.zebra, body: 'Drop the zebra.' });
    const c2 = await ada.comment({ page: 0, rect: s.rects.final, body: 'Shorten this.' });
    const c3 = await phone.comment({ page: 0, rect: s.rects.closes, body: 'Typo.' });
    const c4 = await phone.comment({ page: 0, rect: s.rects.compiled, body: 'Say which compiler.' });
    const c5 = await ben.comment({ page: 0, rect: s.rects.zebra, body: 'Keep the zebra.' });
    await s.sync();
    const [n1] = s.notesOf(c1.clientId), [n2] = s.notesOf(c2.clientId), [n3] = s.notesOf(c3.clientId), [n4] = s.notesOf(c4.clientId), [n5] = s.notesOf(c5.clientId);
    const note = (id: string) => paper.store.annotation('paper', id);
    assert.equal(n1.author?.email, undefined);
    assert.deepEqual((await s.listed()).shares[0].reviewers.map(r => r.email), [undefined, undefined, undefined]);
    paper.store.saveAnnotation({ ...n2, taskId: 'task-1' });
    paper.store.saveAnnotation({ ...n4, taskId: 'task-1' });

    // Ada signs in on her laptop: her notes carry the address, the one already sent too. No prompt holds it.
    paper.server.account(s.share.shareId, ada.participantId, 'ada@example.org');
    await s.sync();
    assert.deepEqual(note(n1.id).author, { id: n1.author!.id, name: 'Ada Lovelace', kind: 'guest', email: 'ada@example.org' });
    assert.deepEqual(note(n2.id).author, note(n1.id).author);
    assert.equal(note(n2.id).taskId, 'task-1');
    assert.equal(note(n5.id).author?.email, undefined);
    assert.deepEqual((await s.listed()).shares[0].reviewers.map(r => [r.displayName, r.email]), [['Ada Lovelace', 'ada@example.org'], ['Ada (phone)', undefined], ['Ben', undefined]]);

    // She signs in on the phone too: its comments are her account's, and the guest is gone.
    paper.server.merge(s.share.shareId, phone.participantId, ada.participantId);
    await s.sync();
    assert.deepEqual(note(n3.id).author, note(n1.id).author);
    assert.equal(note(n3.id).share?.participantId, ada.participantId);
    assert.equal(note(n3.id).comment, 'Typo.');
    assert.equal(note(n4.id).author?.name, 'Ada (phone)', 'a note already sent keeps the author it was sent with');
    assert.equal(note(n4.id).share?.participantId, phone.participantId);
    assert.deepEqual((await s.listed()).shares[0].reviewers.map(r => [r.displayName, r.commentCount]), [['Ada Lovelace', 4], ['Ben', 1]]);
    assert.equal(s.notes().length, 5);

    // A later rename reaches the moved note too, and replaying everything changes nothing.
    await ada.rename('Ada L.');
    await s.sync();
    assert.equal(note(n3.id).author?.name, 'Ada L.');
    assert.equal(note(n2.id).author?.name, 'Ada Lovelace', 'a note already sent keeps the name it was sent with');
    const before = JSON.stringify(s.notes());
    s.replay();
    await s.sync();
    assert.equal(JSON.stringify(s.notes()), before);

    // An address that is not one visible address is not shown as one.
    for (const bad of ['ada@example.org\u202Egro.live@ada', 'ada at example.org', 'a@b@c', '@example.org', 42, 'x'.repeat(320) + '@example.org']) {
      paper.server.account(s.share.shareId, ada.participantId, bad);
      await s.sync();
      assert.equal(note(n1.id).author?.email, undefined, String(bad));
      assert.equal((await s.listed()).shares[0].reviewers[0].email, undefined, String(bad));
    }
    paper.server.account(s.share.shareId, ada.participantId, 'ada@example.org');
    await s.sync();
    assert.equal(note(n1.id).author?.email, 'ada@example.org');

    // Her account is deleted: the notes keep her name and lose the address.
    paper.server.account(s.share.shareId, ada.participantId, null);
    await s.sync();
    assert.deepEqual(note(n1.id).author, { id: n1.author!.id, name: 'Ada L.', kind: 'guest' });
    assert.equal(note(n3.id).author?.email, undefined);
    assert.deepEqual(note(n2.id).author, { id: n1.author!.id, name: 'Ada Lovelace', kind: 'guest' }, 'the address leaves a note already sent too');
  } finally { await paper.close(); }
});

test('a reviewer edit or deletion never changes a note the author resolved or sent', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper();
  try {
    const s = await shared(paper);
    const ada = await s.reviewer('Ada');
    const c1 = await ada.comment({ page: 0, rect: s.rects.zebra, body: 'Drop the zebra.' });
    const c2 = await ada.comment({ page: 0, rect: s.rects.final, body: 'Shorten this.' });
    const c3 = await ada.comment({ page: 0, rect: s.rects.closes, body: 'Typo.' });
    await s.sync();
    const [n1] = s.notesOf(c1.clientId), [n2] = s.notesOf(c2.clientId), [n3] = s.notesOf(c3.clientId);
    const resolution = { actor: 'author', at: 1, buildKey: null, note: 'Done in section 2.' };
    paper.store.saveAnnotation({ ...n1, resolution });
    paper.store.saveAnnotation({ ...n2, resolution });
    paper.store.saveAnnotation({ ...n3, taskId: 'task-1' });
    assert.equal((await ada.edit(c1.clientId, 'Drop the zebra now.')).status, 200);
    assert.equal((await ada.remove(c2.clientId)).status, 204);
    assert.equal((await ada.edit(c3.clientId, 'Typo: "teh".')).status, 200);
    await s.sync();
    // Resolved: the note and its resolution stay, and the new text is a new note to look at.
    const resolved = paper.store.annotation('paper', n1.id);
    assert.equal(resolved.comment, 'Drop the zebra.');
    assert.deepEqual(resolved.resolution, resolution);
    const [, n1b] = s.notesOf(c1.clientId);
    assert.equal(n1b.comment, 'Drop the zebra now.');
    assert.equal(n1b.resolution, undefined);
    // Resolved, then deleted by the reviewer: it stays.
    assert.equal(paper.store.annotation('paper', n2.id).deletedAt, undefined);
    assert.equal(s.notesOf(c2.clientId).length, 1);
    // Sent: the task keeps the text it was given, and the new text is a new, unsent note.
    const sent = paper.store.annotation('paper', n3.id);
    assert.equal(sent.comment, 'Typo.');
    assert.equal(sent.taskId, 'task-1');
    const [, n3b] = s.notesOf(c3.clientId);
    assert.equal(n3b.comment, 'Typo: "teh".');
    assert.equal(n3b.taskId, undefined);
    // Replaying the window adds nothing more.
    s.replay();
    await s.sync();
    assert.equal(s.notes().length, 5);
  } finally { await paper.close(); }
});

test('stopping sharing pulls once more, then the share no longer syncs', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper();
  try {
    const s = await shared(paper);
    const ada = await s.reviewer('Ada');
    await ada.comment({ page: 0, rect: s.rects.zebra, body: 'Last word.' });
    const revoked = await paper.request('POST', `/api/projects/paper/shares/${s.share.shareId}/revoke`);
    assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
    const ended = revoked.body as PaperShare;
    assert.equal(ended.status, 'revoked');
    assert.equal(ended.pullable, false);
    assert.equal(s.notes().length, 1, 'the comment made before the end arrived in the final pull');
    // The link no longer works for the reviewer.
    assert.equal((await ada.comment({ page: 0, rect: s.rects.final, body: 'Too late.' })).status, 410);
    const before = paper.server.requests.length;
    assert.deepEqual((await paper.request('POST', '/api/projects/paper/shares/sync')).body, { synced: 0, failed: 0, changes: 0 });
    assert.equal(paper.server.requests.length, before);
    // An ended share takes no upload.
    assert.equal((await paper.request('POST', `/api/projects/paper/shares/${s.share.shareId}/upload`)).status, 410);
    // The author key never appears in what the workspace receives.
    assert.ok(!JSON.stringify(ended).includes('authorKey'));
    assert.ok(!JSON.stringify(await s.listed()).includes(paper.store.db.prepare('SELECT author_key FROM share_links').get()!.author_key as string));
  } finally { await paper.close(); }
});

test('stopping a share the service no longer knows ends it here too', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper();
  try {
    const s = await shared(paper);
    // The account was deleted, or the service purged the share: it answers not_found.
    paper.server.shares.delete(s.share.shareId);
    const pulled = await paper.request('POST', '/api/projects/paper/shares/sync');
    assert.deepEqual(pulled.body, { synced: 0, failed: 1, changes: 0 });
    assert.equal((await s.listed()).shares[0].status, 'active', 'a failed pull alone ends nothing');
    const revoked = await paper.request('POST', `/api/projects/paper/shares/${s.share.shareId}/revoke`);
    assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
    assert.deepEqual([revoked.body.status, revoked.body.pullable], ['revoked', false]);
    assert.deepEqual((await paper.request('POST', '/api/projects/paper/shares/sync')).body, { synced: 0, failed: 0, changes: 0 });
  } finally { await paper.close(); }
});

test('a reviewer\'s name and text arrive as one visible line and ordinary line breaks, whatever the service sent', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper();
  try {
    const s = await shared(paper);
    // The fake service stores names as sent, as a service that failed to normalize would.
    const ada = await s.reviewer('  Ada\u202E \n Lovelace\u200B ');
    const first = await ada.comment({ page: 0, rect: s.rects.zebra, body: 'One\u2028Two\u0085Three\u2029Four' });
    await s.sync();
    const [note] = s.notesOf(first.clientId);
    assert.equal(note.comment, 'One\nTwo\nThree\nFour');
    assert.equal(note.author?.name, 'Ada Lovelace');
    assert.deepEqual((await s.listed()).shares[0].reviewers.map(reviewer => reviewer.displayName), ['Ada Lovelace']);
    // The note still counts as the reviewer's own text: their edit updates it in place.
    await ada.edit(first.clientId, 'One\u2028Two, revised');
    await s.sync();
    assert.deepEqual(s.notesOf(first.clientId).map(item => item.comment), ['One\nTwo, revised']);
    // A comment at the service's limit, which counts characters, arrives whole.
    const long = await ada.comment({ page: 0, rect: s.rects.zebra, body: '\u{1F600}'.repeat(SHARE_LIMITS.bodyChars) });
    await s.sync();
    assert.equal(Array.from(s.notesOf(long.clientId)[0].comment).length, SHARE_LIMITS.bodyChars);
    // A name of nothing visible still names someone: a filler draws as little as a zero-width space.
    await ada.rename('\u3164\u200B\u202E');
    await s.sync();
    assert.equal(s.notesOf(first.clientId)[0].author?.name, 'Reviewer');
  } finally { await paper.close(); }
});

test('the last pull after a share ends still brings a comment accepted just before the end', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper();
  try {
    const s = await shared(paper);
    const ada = await s.reviewer('Ada');
    await ada.comment({ page: 0, rect: s.rects.zebra, body: 'First.' });
    const remote = paper.server.shares.get(s.share.shareId)!;
    // Right after the service answers a pull, Ada comments and then the link expires.
    let raced = false;
    paper.server.afterRoute = async (method, path) => {
      if (raced || method !== 'GET' || !path.endsWith('/changes')) return;
      raced = true;
      assert.equal((await ada.comment({ page: 0, rect: s.rects.final, body: 'Just in time.' })).status, 201);
      remote.expiresAt = new Date(Date.now() - 1000).toISOString();
    };
    await paper.request('POST', '/api/projects/paper/shares/sync');
    paper.server.afterRoute = undefined;
    await paper.request('POST', '/api/projects/paper/shares/sync');
    assert.deepEqual(s.notes().map(note => note.comment).sort(), ['First.', 'Just in time.']);
    const [listed] = (await s.listed()).shares;
    assert.equal(listed.status, 'expired');
    assert.equal(listed.pullable, false);
  } finally { await paper.close(); }
});

test('a comment on a page the shared PDF does not have, or with a malformed mark, becomes no note', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper();
  try {
    const s = await shared(paper);
    const ada = await s.reviewer('Ada');
    const good = await ada.comment({ page: 0, rect: s.rects.zebra, body: 'Fine.' });
    // What a service that failed to validate could send.
    const remote = paper.server.shares.get(s.share.shareId)!;
    const bad = await ada.comment({ page: 0, rect: s.rects.final, body: 'Bad page.' }), odd = await ada.comment({ page: 0, rect: s.rects.closes, body: 'Bad box.' });
    remote.comments.find(c => c.clientId === bad.clientId)!.page = 7;
    remote.comments.find(c => c.clientId === odd.clientId)!.rect = [0.5, 0.5, 0.1, 2];
    await s.sync();
    assert.deepEqual(s.notes().map(note => note.comment), ['Fine.']);
    assert.equal(s.notesOf(good.clientId).length, 1);
  } finally { await paper.close(); }
});
