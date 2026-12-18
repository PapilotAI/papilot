import assert from 'node:assert/strict';
import test from 'node:test';
import { FakeReviewer, FakeShareServer } from './fixtures/share-server.ts';
import { latexAvailable, sharePaper } from './fixtures/share-paper.ts';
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
  const reviewer = (name: string) => new FakeReviewer(paper.server, FakeShareServer.token(share.directLinkUrl)).join(name);
  const sync = async () => {
    const result = await paper.request('POST', `/api/projects/paper/shares/${share.shareId}/sync`);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body as PaperShare;
  };
  const notes = () => paper.store.annotations('paper', true).filter(note => note.share?.shareId === share.shareId);
  const note = (commentId: string) => notes().find(item => item.share?.commentId === commentId);
  const commentId = (clientId: string) => [...paper.server.shares.get(share.shareId)!.comments].find(c => c.clientId === clientId)!.commentId;
  const row = (id: string) => paper.store.db.prepare('SELECT * FROM share_comment_notes WHERE share_id=? AND comment_id=?').get(share.shareId, id) as { state: string; seen_revision: number; applied_revision: number; pending_body: string | null } | undefined;
  return { built, share, rects, reviewer, sync, notes, note, commentId, row };
}

test('pulling reviewer comments imports each once, and edits, deletions and renames follow the untouched-note rules', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper();
  try {
    const s = await shared(paper);
    const ada = await s.reviewer('Ada\nLovelace'), ben = await s.reviewer('Ben');
    const c1 = await ada.comment({ page: 0, rect: s.rects.zebra, body: 'Drop the zebra.' });
    const c2 = await ada.comment({ page: 0, rect: s.rects.final, body: 'Shorten this.' });
    const c3 = await ada.comment({ page: 0, rect: s.rects.closes, body: 'Region note', kind: 'point' });
    const c4 = await ben.comment({ page: 0, rect: s.rects.compiled, body: 'Oops' });
    // Ben deletes his only comment before the author's Papilot ever saw it.
    assert.equal((await ben.remove(c4.clientId, 1)).status, 204);

    await s.sync();
    assert.equal(s.notes().length, 3);
    const n1 = s.note(s.commentId(c1.clientId))!;
    assert.equal(n1.comment, 'Drop the zebra.');
    assert.equal(n1.key, s.built.buildKey);
    assert.equal(n1.page, 0);
    assert.equal(n1.author?.name, 'Ada Lovelace', 'control characters and newlines leave display names');
    assert.equal(n1.author?.kind, 'guest');
    assert.deepEqual(n1.source?.lines, [3, 3]);
    assert.equal(s.note(s.commentId(c3.clientId))!.kind, 'point');
    // A comment first seen deleted only records its tombstone.
    assert.equal(s.note(s.commentId(c4.clientId)), undefined);
    assert.equal(s.row(s.commentId(c4.clientId))?.state, 'tombstone');

    // Pulling again, and replaying the whole window from the start, changes nothing.
    const snapshot = JSON.stringify(s.notes());
    await s.sync();
    paper.store.db.prepare('UPDATE shares SET cursor=0 WHERE share_id=?').run(s.share.shareId);
    await s.sync();
    assert.equal(JSON.stringify(s.notes()), snapshot);

    // An untouched note takes the reviewer's edit, keeping its place.
    paper.store.saveAnnotation({ ...paper.store.annotation('paper', n1.id), rect: [0.1, 0.1, 0.2, 0.2] });
    assert.equal((await ada.edit(c1.clientId, 'Drop the zebra entirely.', 1)).status, 200);
    await s.sync();
    const edited = paper.store.annotation('paper', n1.id);
    assert.equal(edited.comment, 'Drop the zebra entirely.');
    assert.equal(edited.share?.revision, 2);
    assert.deepEqual(edited.rect, [0.1, 0.1, 0.2, 0.2], 'geometry stays as re-anchoring left it');

    // A note the author edited keeps the author's text; the edit waits.
    const n2 = s.note(s.commentId(c2.clientId))!;
    paper.store.saveAnnotation({ ...n2, comment: 'Shorten this. (I agree)' });
    assert.equal((await ada.edit(c2.clientId, 'Shorten this paragraph.', 1)).status, 200);
    // The workspace's background pull: what arrived, and what waits for the author.
    assert.deepEqual((await paper.request('POST', '/api/projects/paper/shares/sync')).body, { synced: 1, failed: 0, changes: 1, deferred: 1 });
    assert.deepEqual((await paper.request('POST', '/api/projects/paper/shares/sync')).body, { synced: 1, failed: 0, changes: 0, deferred: 1 });
    assert.equal(paper.store.annotation('paper', n2.id).comment, 'Shorten this. (I agree)');
    assert.equal(s.row(s.commentId(c2.clientId))?.state, 'deferred');
    let listed = (await paper.request('GET', '/api/projects/paper/shares')).body as PaperShares;
    assert.deepEqual(listed.deferred, [{ annotationId: n2.id, shareId: s.share.shareId, body: 'Shorten this paragraph.' }]);
    // The author takes the reviewer's text.
    assert.equal((await paper.request('POST', `/api/projects/paper/shares/deferred/${n2.id}`, { action: 'apply' })).status, 200);
    assert.equal(paper.store.annotation('paper', n2.id).comment, 'Shorten this paragraph.');
    listed = (await paper.request('GET', '/api/projects/paper/shares')).body as PaperShares;
    assert.deepEqual(listed.deferred, []);
    // Applied, the note is untouched again and takes the next edit itself.
    assert.equal((await ada.edit(c2.clientId, 'Cut this paragraph.', 2)).status, 200);
    await s.sync();
    assert.equal(paper.store.annotation('paper', n2.id).comment, 'Cut this paragraph.');

    // A note sent in a task is never deleted by the reviewer; the tombstone is recorded.
    const n3 = s.note(s.commentId(c3.clientId))!;
    paper.store.saveAnnotation({ ...n3, taskId: 'task-1' });
    assert.equal((await ada.remove(c3.clientId, 1)).status, 204);
    await s.sync();
    assert.equal(paper.store.annotation('paper', n3.id).deletedAt, undefined);
    assert.equal(s.row(s.commentId(c3.clientId))?.state, 'tombstone');

    // An untouched note goes when the reviewer deletes the comment.
    assert.equal((await ada.remove(c1.clientId, 2)).status, 204);
    await s.sync();
    assert.ok(paper.store.annotation('paper', n1.id).deletedAt);

    // A rename reaches every note of that reviewer.
    await ada.rename('Ada L.');
    await s.sync();
    assert.equal(paper.store.annotation('paper', n2.id).author?.name, 'Ada L.');
    // A deleted comment stays deleted even if a stale page replays it.
    paper.store.db.prepare('UPDATE shares SET cursor=0 WHERE share_id=?').run(s.share.shareId);
    await s.sync();
    assert.ok(paper.store.annotation('paper', n1.id).deletedAt);
    assert.equal(s.notes().length, 3);
  } finally { await paper.close(); }
});

test('a locally deleted note keeps the reviewer\'s later edit deferred, and the cursor advances page by page', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper({ pageSize: 2 });
  try {
    const s = await shared(paper);
    const ada = await s.reviewer('Ada');
    const made = [];
    for (const rect of [s.rects.zebra, s.rects.final, s.rects.closes]) made.push(await ada.comment({ page: 0, rect, body: 'Comment' }));
    const cursor = () => (paper.store.db.prepare('SELECT cursor FROM shares WHERE share_id=?').get(s.share.shareId) as { cursor: number }).cursor;
    // Pages of two changes: Ada joining (seq 1) and her first comment (2), then
    // the other two. The second page fails: the first stays applied.
    paper.server.fault('GET', /\/changes$/, 'fail', { skip: 1 });
    assert.equal((await paper.request('POST', `/api/projects/paper/shares/${s.share.shareId}/sync`)).status, 503);
    assert.equal(cursor(), 2);
    assert.equal(s.notes().length, 1);
    await s.sync();
    assert.equal(cursor(), 4);
    assert.equal(s.notes().length, 3);

    // The author deletes a note; the reviewer's later edit does not bring it back.
    const target = s.note(s.commentId(made[0].clientId))!;
    paper.store.deleteAnnotation('paper', target.id);
    assert.equal((await ada.edit(made[0].clientId, 'Changed', 1)).status, 200);
    // The page fails once: nothing is applied and the cursor stays.
    paper.server.fault('GET', /\/changes$/, 'fail');
    assert.equal((await paper.request('POST', `/api/projects/paper/shares/${s.share.shareId}/sync`)).status, 503);
    assert.equal(cursor(), 4);
    assert.match(((await paper.request('GET', '/api/projects/paper/shares')).body as PaperShares).shares[0].lastError || '', /busy/);
    await s.sync();
    assert.equal(cursor(), 5);
    assert.ok(paper.store.annotation('paper', target.id).deletedAt);
    assert.equal(s.row(s.commentId(made[0].clientId))?.state, 'deferred');
    // A deleted note is not offered as a deferred change.
    assert.deepEqual(((await paper.request('GET', '/api/projects/paper/shares')).body as PaperShares).deferred, []);
    assert.equal(paper.store.annotation('paper', target.id).comment, 'Comment');
  } finally { await paper.close(); }
});

test('stopping sharing pulls once more, then the share no longer syncs', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper();
  try {
    const s = await shared(paper);
    const ada = await s.reviewer('Ada');
    await ada.comment({ page: 0, rect: s.rects.zebra, body: 'Last word.' });
    const rotated = await paper.request('POST', `/api/projects/paper/shares/${s.share.shareId}/rotate-link`);
    assert.equal(rotated.status, 200);
    assert.notEqual((rotated.body as PaperShare).linkUrl, s.share.linkUrl);
    const closed = await paper.request('PATCH', `/api/projects/paper/shares/${s.share.shareId}`, { acceptingComments: false });
    assert.equal((closed.body as PaperShare).acceptingComments, false);
    const revoked = await paper.request('POST', `/api/projects/paper/shares/${s.share.shareId}/revoke`);
    assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
    const ended = revoked.body as PaperShare;
    assert.equal(ended.status, 'revoked');
    assert.equal(ended.pullable, false);
    assert.equal(s.notes().length, 1, 'the comment made before the end arrived in the final pull');
    const before = paper.server.requests.length;
    const bulk = await paper.request('POST', '/api/projects/paper/shares/sync');
    assert.deepEqual(bulk.body, { synced: 0, failed: 0, changes: 0, deferred: 0 });
    assert.equal(paper.server.requests.length, before);
    // An ended share takes no new version.
    assert.equal((await paper.request('POST', `/api/projects/paper/shares/${s.share.shareId}/publish`, s.built)).status, 410);
    // The author key and links never appear in server logs or errors.
    assert.ok(!JSON.stringify(ended).includes('authorKey'));
  } finally { await paper.close(); }
});
