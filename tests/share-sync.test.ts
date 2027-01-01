import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { FakeReviewer, FakeShareServer } from './fixtures/share-server.ts';
import { INTRO, latexAvailable, sharePaper } from './fixtures/share-paper.ts';
import { SHARE_LIMITS, type ShareRect } from '../src/share-contract.ts';
import type { PaperShare, PaperShares } from '../src/shared.ts';

const skip = !latexAvailable && 'needs latexmk and pdflatex';
type Paper = Awaited<ReturnType<typeof sharePaper>>;
/** What this computer keeps of a comment. */
type NoteRow = { annotation_id: string | null; seq: number; body: string; version: number; kind: string | null; page: number | null; rect: string | null; rects: string | null; quote: string; deleted: number; placed_version: number };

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
  /** The workspace's pull: what it reports, after checking that nothing failed. Placing, which follows a pull, has ended too. */
  const sync = async () => {
    const result = await paper.request('POST', '/api/projects/paper/shares/sync');
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.failed, 0, JSON.stringify(result.body));
    await paper.service.settled();
    return result.body as { synced: number; failed: number; changes: number };
  };
  const notes = () => paper.store.annotations('paper', true).filter(note => note.share?.shareId === share.shareId);
  const commentId = (clientId: string) => [...paper.server.shares.get(share.shareId)!.comments].find(c => c.clientId === clientId)!.commentId;
  /** The notes of one comment, oldest first. */
  const notesOf = (clientId: string) => notes().filter(item => item.share?.commentId === commentId(clientId));
  const row = (clientId: string) => paper.store.db.prepare('SELECT * FROM share_link_notes WHERE share_id=? AND comment_id=?').get(share.shareId, commentId(clientId)) as NoteRow | undefined;
  const listed = async () => (await paper.request('GET', '/api/projects/paper/shares')).body as PaperShares;
  const cursor = () => (paper.store.db.prepare('SELECT cursor FROM share_links WHERE share_id=?').get(share.shareId) as { cursor: number }).cursor;
  const replay = () => { paper.store.db.prepare('UPDATE share_links SET cursor=0 WHERE share_id=?').run(share.shareId); };
  /**
   * The author rewrites the introduction and updates the link with the new PDF: a paragraph in front moves every
   * passage down the page, and the last paragraph is replaced. Placing, which follows the upload, has ended too.
   */
  const update = async (lead = 'A paragraph written after sharing.') => {
    fs.writeFileSync(path.join(paper.root, 'paper/sections/intro.tex'), `${lead}\n\n${INTRO.replace('A final paragraph closes the introduction.', 'The introduction ends here.')}`);
    const next = await paper.build();
    const updated = await paper.request('POST', `/api/projects/paper/shares/${share.shareId}/versions`, next);
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.deepEqual([updated.body.pendingVersion, updated.body.uploadError], [null, null]);
    await paper.service.settled();
    return { ...next, version: updated.body.version as number, zebra: await paper.wordRect(next.buildKey, 'zebra') };
  };
  /** What the service has of where comments sit in other versions, and the requests that brought it: how many placements each carried. */
  const placements = () => paper.server.placements(share.shareId);
  const placementRequests = () => paper.server.requests.filter(request => request.method === 'PUT' && request.path.endsWith('/placements')).map(request => request.placements);
  /** The folder in the build cache of a version's build. */
  const buildFolder = (version: number) => path.join(paper.buildCache(),
    (JSON.parse((paper.store.db.prepare('SELECT build FROM share_link_versions WHERE share_id=? AND version=?').get(share.shareId, version) as { build: string }).build) as { folder: string }).folder);
  return { built, share, rects, reviewer, sync, notes, notesOf, commentId, row, listed, cursor, replay, update, placements, placementRequests, buildFolder };
}

/** Whether a place found for a mark is where `word` is: its middle lies in the word's box. */
const at = (place: { rect: ShareRect }, word: ShareRect) => {
  const x = (place.rect[0] + place.rect[2]) / 2, y = (place.rect[1] + place.rect[3]) / 2;
  return word[0] <= x && x <= word[2] && word[1] <= y && y <= word[3];
};

test('pulling reviewer comments imports each once, and an edit, deletion or rename changes only notes that are still the reviewer\'s', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper();
  try {
    const s = await shared(paper);
    const ada = await s.reviewer('Ada\nLovelace'), ben = await s.reviewer('Ben');
    const c1 = await ada.comment({ page: 0, rect: s.rects.zebra, body: 'Drop the zebra.' });
    const c2 = await ada.comment({ page: 0, rect: s.rects.final, body: 'Shorten this.' });
    const c3 = await ada.comment({ page: 0, rect: s.rects.closes, body: 'Region note', kind: 'point' });
    const c4 = await ben.comment({ page: 0, rect: s.rects.compiled, body: 'Oops' });
    // Nothing a reviewer has not sent reaches the author.
    assert.deepEqual(await s.sync(), { synced: 1, failed: 0, changes: 0 });
    assert.deepEqual((await s.listed()).shares[0].reviewers, []);
    await ada.send();
    // Ben sends his only comment, takes it back and sends that, before the author's Papilot ever saw it.
    await ben.send();
    assert.equal((await ben.remove(c4.clientId)).status, 204);
    await ben.send();

    await s.sync();
    assert.equal(s.notes().length, 3);
    const [n1] = s.notesOf(c1.clientId);
    assert.equal(n1.comment, 'Drop the zebra.');
    assert.equal(n1.key, s.built.buildKey);
    assert.equal(n1.page, 0);
    assert.equal(n1.author?.name, 'Ada Lovelace', 'control characters and newlines leave display names');
    assert.equal(n1.author?.kind, 'guest');
    // The only time a note has is when its comment was sent.
    assert.equal(n1.createdAt, Date.parse(paper.server.shares.get(s.share.shareId)!.comments.find(comment => comment.clientId === c1.clientId)!.sentAt!));
    assert.deepEqual(n1.share, { shareId: s.share.shareId, commentId: n1.share!.commentId, participantId: ada.participantId });
    assert.deepEqual(n1.source?.lines, [3, 3]);
    assert.equal(s.notesOf(c3.clientId)[0].kind, 'point');
    // A comment first seen deleted creates nothing.
    assert.deepEqual(s.notesOf(c4.clientId), []);
    assert.deepEqual([s.row(c4.clientId)?.annotation_id, s.row(c4.clientId)?.deleted], [null, 1]);
    // Each comment is kept with its version and its mark there, and the text the PDF has under it.
    const kept = s.row(c1.clientId)!;
    assert.deepEqual([kept.version, kept.kind, kept.page, JSON.parse(kept.rect!), JSON.parse(kept.rects!), kept.quote, kept.deleted, kept.placed_version], [1, null, 0, s.rects.zebra, [s.rects.zebra], 'zebra', 0, 0]);
    assert.equal(s.row(c3.clientId)!.kind, 'point');

    // Pulling again, and replaying the whole window from the start, changes nothing.
    const before = JSON.stringify(s.notes());
    await s.sync();
    s.replay();
    await s.sync();
    assert.equal(JSON.stringify(s.notes()), before);

    // A note that still has the reviewer's text takes their edit, keeping its place and group.
    paper.store.saveAnnotation({ ...paper.store.annotation('paper', n1.id), rect: [0.1, 0.1, 0.2, 0.2], group: 'yellow' });
    assert.equal((await ada.edit(c1.clientId, 'Drop the zebra entirely.')).status, 200);
    // The edit is the reviewer's own until it is sent.
    await s.sync();
    assert.equal(paper.store.annotation('paper', n1.id).comment, 'Drop the zebra.');
    await ada.send();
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
    const resent = await ada.send();
    assert.deepEqual((await paper.request('POST', '/api/projects/paper/shares/sync')).body, { synced: 1, failed: 0, changes: 1 });
    assert.deepEqual((await paper.request('POST', '/api/projects/paper/shares/sync')).body, { synced: 1, failed: 0, changes: 0 });
    assert.equal(paper.store.annotation('paper', n2.id).comment, 'Shorten this. (I agree)');
    const [, n2b] = s.notesOf(c2.clientId);
    assert.equal(s.notesOf(c2.clientId).length, 2);
    assert.equal(n2b.comment, 'Shorten this paragraph.');
    assert.equal(n2b.createdAt, Date.parse(resent.sentAt!));
    assert.deepEqual([n2b.key, n2b.page, n2b.rect, n2b.quote, n2b.source], [n2.key, n2.page, n2.rect, n2.quote, n2.source]);
    assert.deepEqual(n2b.author, n2.author);
    // Later edits follow the new note.
    assert.equal((await ada.edit(c2.clientId, 'Cut this paragraph.')).status, 200);
    await ada.send();
    await s.sync();
    assert.equal(paper.store.annotation('paper', n2b.id).comment, 'Cut this paragraph.');
    assert.equal(paper.store.annotation('paper', n2.id).comment, 'Shorten this. (I agree)');
    assert.equal(s.notesOf(c2.clientId).length, 2);

    // A note sent to a task is never deleted by the reviewer.
    const [n3] = s.notesOf(c3.clientId);
    paper.store.saveAnnotation({ ...n3, taskId: 'task-1' });
    assert.equal((await ada.remove(c3.clientId)).status, 204);
    await ada.send();
    await s.sync();
    assert.equal(paper.store.annotation('paper', n3.id).deletedAt, undefined);

    // A note that is still the reviewer's goes when they delete the comment and send that.
    assert.equal((await ada.remove(c1.clientId)).status, 204);
    await s.sync();
    assert.equal(paper.store.annotation('paper', n1.id).deletedAt, undefined);
    await ada.send();
    await s.sync();
    assert.ok(paper.store.annotation('paper', n1.id).deletedAt);
    assert.equal(s.row(c1.clientId)!.deleted, 1);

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
    await ada.send();
    // Pages of two changes: Ada (seq 1) and one of her comments (2), then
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
    await ada.send();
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
    await ada.send();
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
    for (const reviewer of [ada, phone, ben]) await reviewer.send();
    await s.sync();
    // Reviewers are listed in the order of their ids, which are random: by name here.
    const reviewers = async () => (await s.listed()).shares[0].reviewers.sort((a, b) => a.displayName < b.displayName ? -1 : 1);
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
    assert.deepEqual((await reviewers()).map(r => [r.displayName, r.email]), [['Ada (phone)', undefined], ['Ada Lovelace', 'ada@example.org'], ['Ben', undefined]]);

    // She signs in on the phone too: its comments are her account's, and the guest is gone.
    paper.server.merge(s.share.shareId, phone.participantId, ada.participantId);
    await s.sync();
    assert.deepEqual(note(n3.id).author, note(n1.id).author);
    assert.equal(note(n3.id).share?.participantId, ada.participantId);
    assert.equal(note(n3.id).comment, 'Typo.');
    assert.equal(note(n4.id).author?.name, 'Ada (phone)', 'a note already sent keeps the author it was sent with');
    assert.equal(note(n4.id).share?.participantId, phone.participantId);
    assert.deepEqual((await reviewers()).map(r => [r.displayName, r.commentCount]), [['Ada Lovelace', 4], ['Ben', 1]]);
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
      assert.equal((await reviewers())[0].email, undefined, String(bad));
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

test('a deletion the reviewer takes back before sending never reaches the author', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper();
  try {
    const s = await shared(paper);
    const ada = await s.reviewer('Ada');
    const [kept, reworded] = await ada.say({ page: 0, rect: s.rects.zebra, body: 'Which zebra?' }, { page: 0, rect: s.rects.final, body: 'Final?' });
    assert.deepEqual(await s.sync(), { synced: 1, failed: 0, changes: 3 });
    const [note] = s.notesOf(kept.clientId), stored = s.row(kept.clientId);
    const cursor = s.cursor();

    // Ada deletes both and takes that back before she sends, each with the text the author has.
    await ada.remove(kept.clientId);
    await ada.remove(reworded.clientId);
    assert.equal((await ada.edit(kept.clientId, 'Which zebra?')).status, 200);
    assert.equal((await ada.edit(reworded.clientId, 'Final?')).status, 200);
    // Nothing of it is pending, so a send delivers nothing and the pull brings no change: the notes are as they were.
    assert.deepEqual(await ada.send(), { sentAt: null, changes: 0 });
    assert.deepEqual(await s.sync(), { synced: 1, failed: 0, changes: 0 });
    assert.equal(s.cursor(), cursor);
    assert.deepEqual(s.notesOf(kept.clientId), [note]);
    assert.equal(note.deletedAt, undefined);
    assert.deepEqual(s.row(kept.clientId), stored);
    assert.equal(s.notes().length, 2);

    // Taken back with another text, it is an edit of the same comment: the note keeps its place and gets the text.
    await ada.remove(reworded.clientId);
    assert.equal((await ada.edit(reworded.clientId, 'Is this the final paragraph?')).status, 200);
    assert.equal((await ada.send()).changes, 1);
    assert.deepEqual(await s.sync(), { synced: 1, failed: 0, changes: 1 });
    const [rewordedNote, ...others] = s.notesOf(reworded.clientId);
    assert.deepEqual([rewordedNote.comment, rewordedNote.deletedAt, rewordedNote.rect, others.length], ['Is this the final paragraph?', undefined, s.rects.final, 0]);
    assert.deepEqual(s.notesOf(kept.clientId), [note]);
    assert.deepEqual((await s.listed()).shares[0].reviewers.map(reviewer => reviewer.commentCount), [2]);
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
    await ada.send();
    await s.sync();
    const [n1] = s.notesOf(c1.clientId), [n2] = s.notesOf(c2.clientId), [n3] = s.notesOf(c3.clientId);
    const resolution = { actor: 'author', at: 1, buildKey: null, note: 'Done in section 2.' };
    paper.store.saveAnnotation({ ...n1, resolution });
    paper.store.saveAnnotation({ ...n2, resolution });
    paper.store.saveAnnotation({ ...n3, taskId: 'task-1' });
    assert.equal((await ada.edit(c1.clientId, 'Drop the zebra now.')).status, 200);
    assert.equal((await ada.remove(c2.clientId)).status, 204);
    assert.equal((await ada.edit(c3.clientId, 'Typo: "teh".')).status, 200);
    await ada.send();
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
    await ada.say({ page: 0, rect: s.rects.zebra, body: 'Last word.' });
    // What she writes and does not send ends with the link.
    await ada.comment({ page: 0, rect: s.rects.closes, body: 'Never sent.' });
    const revoked = await paper.request('POST', `/api/projects/paper/shares/${s.share.shareId}/revoke`);
    assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
    const ended = revoked.body as PaperShare;
    assert.equal(ended.status, 'revoked');
    assert.equal(ended.pullable, false);
    assert.equal(s.notes().length, 1, 'the comment made before the end arrived in the final pull');
    // The link no longer works for the reviewer.
    assert.equal((await ada.comment({ page: 0, rect: s.rects.final, body: 'Too late.', version: 1 })).status, 410);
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
    const [first] = await ada.say({ page: 0, rect: s.rects.zebra, body: 'One\u2028Two\u0085Three\u2029Four' });
    await s.sync();
    const [note] = s.notesOf(first.clientId);
    assert.equal(note.comment, 'One\nTwo\nThree\nFour');
    assert.equal(note.author?.name, 'Ada Lovelace');
    assert.deepEqual((await s.listed()).shares[0].reviewers.map(reviewer => reviewer.displayName), ['Ada Lovelace']);
    // The note still counts as the reviewer's own text: their edit updates it in place.
    await ada.edit(first.clientId, 'One\u2028Two, revised');
    await ada.send();
    await s.sync();
    assert.deepEqual(s.notesOf(first.clientId).map(item => item.comment), ['One\nTwo, revised']);
    // A comment at the service's limit, which counts characters, arrives whole.
    const [long] = await ada.say({ page: 0, rect: s.rects.zebra, body: '\u{1F600}'.repeat(SHARE_LIMITS.bodyChars) });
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
    await ada.say({ page: 0, rect: s.rects.zebra, body: 'First.' });
    const remote = paper.server.shares.get(s.share.shareId)!;
    // Right after the service answers a pull, Ada sends a comment and then the link expires.
    let raced = false;
    paper.server.afterRoute = async (method, path) => {
      if (raced || method !== 'GET' || !path.endsWith('/changes')) return;
      raced = true;
      assert.equal((await ada.say({ page: 0, rect: s.rects.final, body: 'Just in time.' }))[0].status, 201);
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
    // And a comment on a version this computer never uploaded.
    const lost = await ada.comment({ page: 0, rect: s.rects.compiled, body: 'No such version.' });
    remote.comments.find(c => c.clientId === lost.clientId)!.version = 5;
    await ada.send();
    await s.sync();
    assert.deepEqual(s.notes().map(note => note.comment), ['Fine.']);
    assert.equal(s.notesOf(good.clientId).length, 1);
    // None of them has a mark to place later.
    for (const made of [bad, odd, lost]) assert.deepEqual([s.row(made.clientId)?.annotation_id, s.row(made.clientId)?.page], [null, null]);
  } finally { await paper.close(); }
});

test('a comment becomes a note on the build of its own version, and is placed on the latest version where its passage went', { skip, timeout: 300_000 }, async () => {
  const paper = await sharePaper();
  try {
    const s = await shared(paper);
    const ada = await s.reviewer('Ada');
    const [before] = await ada.say({ page: 0, rect: s.rects.zebra, body: 'Before the update.' });
    await s.sync();
    assert.deepEqual(s.placementRequests(), [], 'a link with one version has nothing to place');

    // The author updates the link: the comment made on version 1 is found in version 2, further down the page.
    const second = await s.update();
    assert.equal(second.version, 2);
    assert.ok(second.zebra[1] > s.rects.zebra[1] && !at({ rect: s.rects.zebra }, second.zebra), 'the passage moved down the page');
    assert.deepEqual(s.placements().map(placed => [placed.commentId, placed.version, placed.page]), [[s.commentId(before.clientId), 2, 0]]);
    assert.ok(at(s.placements()[0], second.zebra), JSON.stringify([s.placements()[0], second.zebra]));
    assert.equal(s.placements()[0].rects.length, 1);
    assert.equal(s.row(before.clientId)!.placed_version, 2);

    // With version 2 there, Ada still comments on version 1, which she has open: on the passage that moved and on
    // the paragraph that is gone. She also comments on version 2.
    const late = await ada.comment({ page: 0, rect: s.rects.zebra, body: 'Still on version 1.', version: 1 });
    const gone = await ada.comment({ page: 0, rect: s.rects.final, body: 'This paragraph went.', version: 1 });
    const fresh = await ada.comment({ page: 0, rect: second.zebra, body: 'On version 2.' });
    assert.deepEqual([late, gone, fresh].map(made => [made.status, made.body.version]), [[201, 1], [201, 1], [201, 2]]);
    await ada.send();
    assert.deepEqual(await s.sync(), { synced: 1, failed: 0, changes: 3 });
    // Each is located on the PDF it was made on, also the ones made on version 1 after version 2 existed.
    const [lateNote] = s.notesOf(late.clientId), [goneNote] = s.notesOf(gone.clientId), [freshNote] = s.notesOf(fresh.clientId);
    assert.deepEqual([lateNote.key, lateNote.page, lateNote.rect, lateNote.quote], [s.built.buildKey, 0, s.rects.zebra, 'zebra']);
    assert.deepEqual([goneNote.key, goneNote.rect, goneNote.quote], [s.built.buildKey, s.rects.final, 'final']);
    assert.deepEqual([freshNote.key, freshNote.rect, freshNote.quote], [second.buildKey, second.zebra, 'zebra']);
    // Its source lines are followed to the file as it is now: two lines further down.
    assert.deepEqual([lateNote.source?.file, lateNote.source?.lines], ['paper/sections/intro.tex', [5, 5]]);
    assert.deepEqual(freshNote.source?.lines, [5, 5]);
    assert.deepEqual([late, gone, fresh].map(made => s.row(made.clientId)!.version), [1, 1, 2]);

    // Placed after the pull: the passage that moved is found, the one that is gone is not, and a comment on the latest version has nothing to place.
    assert.deepEqual(s.placements().map(placed => placed.commentId).sort(), [s.commentId(before.clientId), s.commentId(late.clientId)].sort());
    assert.ok(s.placements().every(placed => placed.version === 2 && at(placed, second.zebra)));
    assert.deepEqual(s.placementRequests(), [1, 1]);
    assert.deepEqual([late, gone, fresh].map(made => s.row(made.clientId)!.placed_version), [2, 2, 0]);
    // The reviewer's own list says where her comment sits in version 2.
    const own = await ada.comments();
    assert.deepEqual(own.find(comment => comment.clientId === late.clientId)!.placements.map(placed => placed.version), [2]);
    assert.deepEqual(own.find(comment => comment.clientId === gone.clientId)!.placements, []);

    // Found or not, a comment is not looked for again: not by another pull, and not when the feed is replayed.
    await s.sync();
    s.replay();
    await s.sync();
    assert.deepEqual(s.placementRequests(), [1, 1]);
    assert.equal(s.notes().length, 4);

    // A third version: everything made before it is placed on it, from the PDF each was made on.
    const third = await s.update('Another paragraph in front.');
    assert.equal(third.version, 3);
    const onThird = s.placements().filter(placed => placed.version === 3);
    assert.deepEqual(onThird.map(placed => placed.commentId).sort(), [before, late, fresh].map(made => s.commentId(made.clientId)).sort());
    assert.ok(onThird.every(placed => at(placed, third.zebra)));
    assert.deepEqual([before, late, gone, fresh].map(made => s.row(made.clientId)!.placed_version), [3, 3, 3, 3]);
    assert.deepEqual(s.placementRequests(), [1, 1, 3]);
  } finally { await paper.close(); }
});

test('placing follows the import and never fails it; a failed request is tried again, and what the author did with a note does not matter', { skip, timeout: 300_000 }, async () => {
  const paper = await sharePaper();
  try {
    const s = await shared(paper);
    const ada = await s.reviewer('Ada');
    const [plain, dropped, rewritten, takenBack] = await ada.say(...['Plain.', 'The author deletes this note.', 'The author rewrites this note.', 'The reviewer takes this back.']
      .map(body => ({ page: 0, rect: s.rects.zebra, body })));
    await s.sync();
    // The author deletes one note and rewrites another; the reviewer takes a comment back and sends that.
    paper.store.deleteAnnotation('paper', s.notesOf(dropped.clientId)[0].id);
    paper.store.saveAnnotation({ ...s.notesOf(rewritten.clientId)[0], comment: 'Rewritten by the author.' });
    await ada.remove(takenBack.clientId);
    await ada.send();
    await s.sync();
    assert.equal(s.row(takenBack.clientId)!.deleted, 1);

    // The service refuses the placements once. The update is not held to that: the new version is shared.
    paper.server.fault('PUT', /\/placements$/, 'fail', { status: 503 });
    const second = await s.update();
    assert.deepEqual([second.version, (await s.listed()).shares[0].lastError], [2, null]);
    assert.deepEqual(s.placementRequests(), [3]);
    assert.deepEqual(s.placements(), []);
    assert.deepEqual([plain, dropped, rewritten].map(made => s.row(made.clientId)!.placed_version), [0, 0, 0], 'a request that failed records nothing');

    // The next pull brings a new comment in first and places afterwards: the placements request is held at the
    // service, and the pull has answered with the note in.
    const [during] = await ada.say({ page: 0, rect: s.rects.zebra, body: 'Sent before the next pull.', version: 1 });
    let arrived!: () => void, release!: () => void;
    const reached = new Promise<void>(resolve => { arrived = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
    paper.server.afterRoute = async (method, route) => {
      if (method !== 'PUT' || !route.endsWith('/placements')) return;
      arrived();
      await held;
    };
    const pulled = await paper.request('POST', '/api/projects/paper/shares/sync');
    assert.deepEqual(pulled.body, { synced: 1, failed: 0, changes: 1 });
    assert.equal(s.notesOf(during.clientId)[0].comment, 'Sent before the next pull.');
    await reached;
    assert.equal(s.row(during.clientId)!.placed_version, 0, 'recorded once the service has answered');
    release();
    await paper.service.settled();
    paper.server.afterRoute = undefined;

    // Tried again and stored: also for the notes the author deleted and rewrote, and not for the comment taken back.
    assert.deepEqual(s.placementRequests(), [3, 4]);
    assert.deepEqual(s.placements().map(placed => placed.commentId).sort(), [plain, dropped, rewritten, during].map(made => s.commentId(made.clientId)).sort());
    assert.ok(s.placements().every(placed => placed.version === 2 && at(placed, second.zebra)));
    assert.deepEqual([plain, dropped, rewritten, during, takenBack].map(made => s.row(made.clientId)!.placed_version), [2, 2, 2, 2, 0]);
    // The author's notes are as the author left them.
    assert.ok(paper.store.annotation('paper', s.notesOf(dropped.clientId)[0].id).deletedAt);
    assert.equal(s.notesOf(rewritten.clientId)[0].comment, 'Rewritten by the author.');

    // A failing placement fails no pull either.
    const [later] = await ada.say({ page: 0, rect: s.rects.zebra, body: 'Later.', version: 1 });
    paper.server.fault('PUT', /\/placements$/, 'fail', { status: 500 });
    assert.deepEqual(await s.sync(), { synced: 1, failed: 0, changes: 1 });
    assert.equal((await s.listed()).shares[0].lastError, null);
    assert.equal(s.notesOf(later.clientId).length, 1);
    assert.equal(s.row(later.clientId)!.placed_version, 0);
    await s.sync();
    assert.equal(s.row(later.clientId)!.placed_version, 2);
    assert.deepEqual(s.placementRequests(), [3, 4, 1, 1]);

    // An ended link takes no placement, and none is tried.
    const [last] = await ada.say({ page: 0, rect: s.rects.zebra, body: 'Last.', version: 1 });
    assert.equal((await paper.request('POST', `/api/projects/paper/shares/${s.share.shareId}/revoke`)).status, 200);
    await paper.service.settled();
    assert.equal(s.notesOf(last.clientId).length, 1, 'the final pull brought the comment in');
    assert.deepEqual(s.placementRequests(), [3, 4, 1, 1]);
  } finally { await paper.close(); }
});

test('more than a hundred comments are placed in several requests, and a request that fails leaves only its own for later', { skip, timeout: 300_000 }, async () => {
  const paper = await sharePaper();
  try {
    const s = await shared(paper);
    const ada = await s.reviewer('Ada'), limit = SHARE_LIMITS.placementsPerRequest, total = limit * 2 + 5;
    for (let n = 0; n < total; n++) assert.equal((await ada.comment({ page: 0, rect: s.rects.zebra, body: `Comment ${n}`, version: 1 })).status, 201);
    // One the re-anchoring cannot find goes in no request.
    const gone = await ada.comment({ page: 0, rect: s.rects.final, body: 'This paragraph went.', version: 1 });
    await ada.send();
    assert.equal((await s.sync()).changes, total + 2);
    assert.equal(s.notes().length, total + 1);
    // The second request fails: the first hundred are recorded, the rest wait for the next pull.
    paper.server.fault('PUT', /\/placements$/, 'fail', { skip: 1 });
    const second = await s.update();
    const recorded = () => (paper.store.db.prepare('SELECT COUNT(*) AS n FROM share_link_notes WHERE share_id=? AND placed_version=2').get(s.share.shareId) as { n: number }).n;
    assert.deepEqual(s.placementRequests(), [limit, limit]);
    assert.equal(s.placements().length, limit);
    assert.equal(recorded(), limit + 1, 'the first request and the comment that was not found');
    assert.equal(s.row(gone.clientId)!.placed_version, 2);
    await s.sync();
    assert.deepEqual(s.placementRequests(), [limit, limit, limit, 5]);
    assert.equal(s.placements().length, total);
    assert.ok(s.placements().every(placed => placed.version === 2 && at(placed, second.zebra)));
    assert.equal(recorded(), total + 1);
    await s.sync();
    assert.deepEqual(s.placementRequests(), [limit, limit, limit, 5]);
  } finally { await paper.close(); }
});

test('marked text that could not be read when its comment arrived is read again before it is placed', { skip, timeout: 300_000 }, async () => {
  const paper = await sharePaper();
  try {
    const s = await shared(paper);
    const second = await s.update();
    const ada = await s.reviewer('Ada');
    // The PDF reader fails for a while: here it refuses a mark as often as the test says, and counts what it is asked.
    const manuscripts = paper.manuscripts, locate = manuscripts.locate.bind(manuscripts);
    const failures = new Map<string, number>(), reads = new Map<string, number>();
    manuscripts.locate = async (...args: Parameters<typeof locate>) => {
      const mark = JSON.stringify(args[3]), left = failures.get(mark) ?? 0;
      reads.set(mark, (reads.get(mark) ?? 0) + 1);
      if (left > 0) { failures.set(mark, left - 1); throw new Error('The PDF reader stopped.'); }
      return locate(...args);
    };
    const asked = (...rects: ShareRect[]) => rects.map(rect => reads.get(JSON.stringify(rect)) ?? 0);
    // Another word of the zebra sentence, whose surroundings stay as they are in later versions.
    const verb = await paper.wordRect(s.built.buildKey, 'mark');
    reads.clear();
    // Three comments on version 1 arrive while it fails: marked text it can read a moment later, marked text it
    // still cannot read then, and a region, which is not found by its text.
    failures.set(JSON.stringify(s.rects.zebra), 1).set(JSON.stringify(verb), 2).set(JSON.stringify(s.rects.final), 1);
    const [moved, unread, region] = await ada.say(
      { page: 0, rect: s.rects.zebra, body: 'Read at the second try.', version: 1 },
      { page: 0, rect: verb, body: 'Not read at the second try either.', version: 1 },
      { page: 0, rect: s.rects.final, rects: [], body: 'A region.', version: 1 });
    assert.deepEqual(await s.sync(), { synced: 1, failed: 0, changes: 4 });
    // Each is a note on its page of version 1, without the text it marks.
    for (const made of [moved, unread, region]) {
      const [note] = s.notesOf(made.clientId);
      assert.deepEqual([note.key, note.page, note.quote, note.source], [s.built.buildKey, 0, '', null], note.comment);
    }
    // The first is read again on its own version, its text is kept, and it is placed on version 2 where its passage went.
    assert.deepEqual([s.row(moved.clientId)!.quote, s.row(moved.clientId)!.placed_version], ['zebra', 2]);
    assert.deepEqual(s.placements().map(placed => [placed.commentId, placed.version]), [[s.commentId(moved.clientId), 2]]);
    assert.ok(at(s.placements()[0], second.zebra), JSON.stringify([s.placements()[0], second.zebra]));
    // The second is read again, still in vain, and recorded as tried; the region is not read again.
    assert.deepEqual([s.row(unread.clientId)!.quote, s.row(unread.clientId)!.placed_version], ['', 2]);
    assert.deepEqual([s.row(region.clientId)!.quote, s.row(region.clientId)!.placed_version], ['', 2]);
    assert.deepEqual(asked(s.rects.zebra, verb, s.rects.final), [2, 2, 1]);
    assert.deepEqual(s.placementRequests(), [1]);
    // Recorded for version 2, neither is read or looked for again by a pull.
    await s.sync();
    assert.deepEqual(asked(s.rects.zebra, verb, s.rects.final), [2, 2, 1]);
    assert.deepEqual(s.placementRequests(), [1]);

    // A third version, with the reader working: the text that was never read is read now, and placed there too.
    const third = await s.update('Another paragraph in front.');
    assert.deepEqual([s.row(unread.clientId)!.quote, s.row(unread.clientId)!.placed_version], ['mark', 3]);
    assert.deepEqual(asked(s.rects.zebra, verb, s.rects.final), [2, 3, 1], 'text that is known is not read again');
    assert.deepEqual(s.placements().filter(placed => placed.version === 3).map(placed => placed.commentId).sort(), [moved, unread].map(made => s.commentId(made.clientId)).sort());
    assert.ok(at(s.placements().find(placed => placed.version === 3 && placed.commentId === s.commentId(moved.clientId))!, third.zebra));
  } finally { await paper.close(); }
});

test('a comment whose own build or the latest version\'s build is gone is not looked for, and one on a build that is gone still arrives on its page', { skip, timeout: 300_000 }, async () => {
  const paper = await sharePaper();
  try {
    const s = await shared(paper);
    const ada = await s.reviewer('Ada');
    const [early] = await ada.say({ page: 0, rect: s.rects.zebra, body: 'While both builds are there.' });
    await s.sync();
    const second = await s.update();
    assert.deepEqual(s.placementRequests(), [1]);
    const [latest, first] = [s.buildFolder(2), s.buildFolder(1)];
    assert.ok(fs.existsSync(path.join(latest, 'result.json')) && fs.existsSync(path.join(first, 'result.json')) && latest !== first);

    // The latest version's build is deleted by hand while Papilot is closed: a comment on version 1 still becomes
    // a note there, and has nowhere to be placed.
    await paper.restart();
    fs.rmSync(latest, { recursive: true, force: true });
    await paper.restart();
    const [unplaced] = await ada.say({ page: 0, rect: s.rects.zebra, body: 'The latest build is gone.', version: 1 });
    await s.sync();
    const [note] = s.notesOf(unplaced.clientId);
    assert.deepEqual([note.key, note.quote, note.source?.file], [s.built.buildKey, 'zebra', 'paper/sections/intro.tex']);
    assert.equal(s.row(unplaced.clientId)!.placed_version, 2, 'recorded as tried');

    // Version 1's build goes too: a comment on it arrives on its page, without source lines, and is recorded as tried.
    await paper.restart();
    fs.rmSync(first, { recursive: true, force: true });
    await paper.restart();
    const [orphan] = await ada.say({ page: 0, rect: s.rects.zebra, body: 'Its own build is gone.', version: 1 });
    // A comment on version 2 arrives the same way.
    const [onLatest] = await ada.say({ page: 0, rect: second.zebra, body: 'On the latest version.' });
    await s.sync();
    const [lost] = s.notesOf(orphan.clientId), [current] = s.notesOf(onLatest.clientId);
    assert.deepEqual([lost.comment, lost.key, lost.page, lost.rect, lost.quote, lost.source], ['Its own build is gone.', s.built.buildKey, 0, s.rects.zebra, '', null]);
    assert.deepEqual([current.key, current.rect, current.source], [second.buildKey, second.zebra, null]);
    assert.deepEqual([orphan, onLatest].map(made => s.row(made.clientId)!.placed_version), [2, 0]);
    // Nothing was sent to the service for any of them.
    assert.deepEqual(s.placementRequests(), [1]);
    assert.deepEqual(s.placements().map(placed => placed.commentId), [s.commentId(early.clientId)]);
  } finally { await paper.close(); }
});
