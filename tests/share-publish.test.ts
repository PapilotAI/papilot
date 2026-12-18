import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { FakeReviewer, FakeShareServer } from './fixtures/share-server.ts';
import { latexAvailable, sharePaper } from './fixtures/share-paper.ts';
import type { PaperShare } from '../src/shared.ts';

const skip = !latexAvailable && 'needs latexmk and pdflatex';
type Row = { upload_id: string; snapshot_id: string | null; version: number | null; state: string; build_key: string; sha256: string };
const rows = (paper: Awaited<ReturnType<typeof sharePaper>>, shareId: string) =>
  paper.store.db.prepare('SELECT * FROM share_snapshots WHERE share_id=? ORDER BY created_at, rowid').all(shareId) as unknown as Row[];
const until = async (check: () => boolean, ms = 20_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 50))) if (check()) return;
  assert.fail('timed out');
};

test('publishing reserves and uploads each version once, resuming a crash at every step with the same upload id', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper();
  try {
    const first = await paper.build();
    const created = await paper.request('POST', '/api/projects/paper/shares', { ...first, title: 'Draft for Ada', expiresInDays: 14 });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const share = created.body as PaperShare;
    assert.equal(share.latest?.version, 1);
    assert.equal(share.latest?.buildKey, first.buildKey);
    // The development bearer, never a Connect token, creates the share.
    assert.equal(paper.server.requests.find(r => r.path === '/v1/client/shares')?.authorization, 'Bearer papilot-share-dev');
    const remote = paper.server.shares.get(share.shareId)!;
    assert.equal(remote.snapshots[0].status, 'ready');
    assert.equal(remote.snapshots[0].pdf!.subarray(0, 5).toString(), '%PDF-');

    // Publishing the same PDF again changes nothing.
    const before = paper.server.requests.length;
    const same = await paper.request('POST', `/api/projects/paper/shares/${share.shareId}/publish`, first);
    assert.equal(same.status, 200);
    assert.equal(paper.server.requests.length, before, 'an identical PDF is not reserved again');

    fs.appendFileSync(path.join(paper.root, 'paper/sections/intro.tex'), '\nA second version adds this sentence.\n');
    const second = await paper.build();
    assert.notEqual(second.buildKey, first.buildKey);
    const publish = () => paper.request('POST', `/api/projects/paper/shares/${share.shareId}/publish`, second);

    // 1. Reserving fails: the staged row stays with its upload id.
    paper.server.fault('POST', /\/snapshots$/, 'fail');
    assert.equal((await publish()).status, 503);
    const staged = rows(paper, share.shareId).at(-1)!;
    assert.equal(staged.state, 'staged');
    // 2. Reserving succeeds but the answer is lost: the retry reserves the same upload.
    paper.server.fault('POST', /\/snapshots$/, 'drop');
    assert.notEqual((await publish()).status, 200);
    assert.equal(rows(paper, share.shareId).at(-1)!.state, 'staged');
    assert.equal(remote.snapshots.length, 2, 'the service reserved version 2 once');
    // 3. The upload succeeds but its answer is lost; then the app restarts.
    paper.server.fault('PUT', /\/pdf$/, 'drop');
    assert.notEqual((await publish()).status, 200);
    const reserved = rows(paper, share.shareId).at(-1)!;
    assert.equal(reserved.state, 'reserved');
    assert.equal(reserved.upload_id, staged.upload_id);
    await paper.restart();
    // Startup finishes the interrupted upload from the stored row.
    await until(() => rows(paper, share.shareId).at(-1)!.state === 'ready');
    const done = rows(paper, share.shareId);
    assert.deepEqual(done.map(row => [row.version, row.state]), [[1, 'ready'], [2, 'ready']]);
    assert.equal(done[1].upload_id, staged.upload_id);
    assert.deepEqual(remote.snapshots.map(s => [s.version, s.status, s.uploadId]), done.map(row => [row.version, 'ready', row.upload_id]));
    const reserves = paper.server.requests.filter(r => r.method === 'POST' && r.path.endsWith('/snapshots')).length;
    assert.equal(reserves, 1 + 3, 'one reservation for version 1, three attempts for version 2');

    // After the restart the paper compiles again; the same PDF publishes nothing.
    assert.equal((await publish()).status, 409, 'a build that is not compiled yet is refused');
    assert.equal((await paper.build()).buildKey, second.buildKey);
    const after = paper.server.requests.length;
    const again = await publish();
    assert.equal(again.status, 200);
    assert.equal((again.body as PaperShare).latest?.version, 2);
    assert.equal(paper.server.requests.length, after);
    // A build that is not the ready one is refused.
    assert.equal((await paper.request('POST', `/api/projects/paper/shares/${share.shareId}/publish`, { ...second, buildKey: 'ffffffffffffffff' })).status, 409);
  } finally { await paper.close(); }
});

test('a pinned build survives deleting the build cache and a restart: comments still find their source lines', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper();
  try {
    const built = await paper.build();
    const rect = await paper.wordRect(built.buildKey, 'zebra');
    const created = await paper.request('POST', '/api/projects/paper/shares', { ...built, title: 'Draft' });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const share = created.body as PaperShare;
    const pin = paper.store.db.prepare('SELECT pin_dir FROM share_snapshots WHERE share_id=?').get(share.shareId) as { pin_dir: string };
    assert.ok(pin.pin_dir.startsWith(path.join(paper.data, 'shares', 'pins')), 'the shared PDF is copied into the data directory');

    const reviewer = await new FakeReviewer(paper.server, FakeShareServer.token(share.directLinkUrl)).join('Ada');
    assert.equal((await reviewer.comment({ page: 0, rect, body: 'Is the zebra needed?', quote: 'untrusted quote' })).status, 201);

    // The author keeps writing after publishing: three lines above the passage.
    const intro = path.join(paper.root, 'paper/sections/intro.tex');
    fs.writeFileSync(intro, 'Added one.\nAdded two.\nAdded three.\n' + fs.readFileSync(intro, 'utf8'));
    // The real build cache goes, as pruning removes it days later, and Papilot restarts.
    await paper.restart();
    assert.ok(fs.existsSync(paper.buildCache()));
    fs.rmSync(paper.buildCache(), { recursive: true, force: true });
    await paper.restart();

    const synced = await paper.request('POST', `/api/projects/paper/shares/${share.shareId}/sync`);
    assert.equal(synced.status, 200, JSON.stringify(synced.body));
    const [note] = paper.store.annotations('paper').filter(item => item.share);
    assert.ok(note, 'the comment became a note');
    assert.equal(note.key, built.buildKey);
    assert.equal(note.document, 'paper/main.tex');
    assert.equal(note.comment, 'Is the zebra needed?');
    assert.deepEqual(note.author, { id: `share:${share.shareId}:${reviewer.participantId}`, name: 'Ada', kind: 'guest' });
    assert.match(note.quote, /zebra/, 'the quote is read from the PDF');
    assert.doesNotMatch(note.quote, /untrusted/);
    // Lines in the nested root's input file, followed to the edited working tree.
    assert.equal(note.source?.file, 'paper/sections/intro.tex');
    assert.deepEqual(note.source?.lines, [6, 6]);
    assert.match(note.source?.excerpt || '', /zebra/);
    // Re-anchoring finds the pinned PDF by key, as the cache would.
    const pinned = await paper.manuscripts.cachedPdf(paper.root, built.buildKey);
    assert.ok(pinned?.startsWith(path.join(paper.data, 'shares', 'pins')));

    // Opening the paper compiles it again; the note moves to the new build.
    const next = await paper.build();
    await paper.request('GET', '/api/projects/paper/manuscript');
    const moved = paper.store.annotation('paper', note.id);
    assert.equal(moved.key, next.buildKey);
    assert.deepEqual(moved.source?.lines, [6, 6]);
  } finally { await paper.close(); }
});

test('a link created while the PDF recompiles shares the build it was asked for, and a crash before uploading resumes it', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper();
  try {
    const first = await paper.build();
    // The author keeps writing: the paper recompiles while the service creates the link.
    let next = '';
    paper.server.afterRoute = async (method, route) => {
      if (method !== 'POST' || route !== '/v1/client/shares' || next) return;
      fs.appendFileSync(path.join(paper.root, 'paper/sections/intro.tex'), '\nWritten while sharing.\n');
      next = (await paper.build()).buildKey;
    };
    const created = await paper.request('POST', '/api/projects/paper/shares', { ...first, title: 'Draft' });
    paper.server.afterRoute = undefined;
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.ok(next && next !== first.buildKey);
    const share = created.body as PaperShare;
    assert.equal(share.latest?.buildKey, first.buildKey, 'the link carries the PDF the author chose');
    assert.equal(share.publishError, null);

    // The share is stored with its upload, so a crash before reserving loses nothing.
    paper.server.fault('POST', /\/snapshots$/, 'drop');
    const second = await paper.request('POST', '/api/projects/paper/shares', { document: first.document, buildKey: next, title: 'Second' });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    const pending = second.body as PaperShare;
    assert.equal(pending.latest, null);
    assert.deepEqual(rows(paper, pending.shareId).map(row => [row.state, row.build_key]), [['staged', next]]);
    await paper.restart();
    await until(() => rows(paper, pending.shareId)[0]?.state === 'ready');
    assert.equal(paper.server.shares.get(pending.shareId)!.snapshots.length, 1);
  } finally { await paper.close(); }
});

test('an upload the service discarded after a day is published again with a fresh upload id', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper();
  try {
    const first = await paper.build();
    const share = (await paper.request('POST', '/api/projects/paper/shares', { ...first, title: 'Draft' })).body as PaperShare;
    fs.appendFileSync(path.join(paper.root, 'paper/sections/intro.tex'), '\nA second version.\n');
    const second = await paper.build();
    // Reserved, then the upload fails and Papilot is closed for two days.
    paper.server.fault('PUT', /\/pdf$/, 'fail');
    assert.notEqual((await paper.request('POST', `/api/projects/paper/shares/${share.shareId}/publish`, second)).status, 200);
    const reserved = rows(paper, share.shareId).at(-1)!;
    assert.equal(reserved.state, 'reserved');
    const remote = paper.server.shares.get(share.shareId)!;
    const later = Date.now() + 2 * 86_400_000;
    paper.server.now = () => later;
    paper.server.collect();
    assert.equal(remote.snapshots.at(-1)!.status, 'failed');

    await paper.restart();
    await until(() => rows(paper, share.shareId).every(row => row.state === 'ready'));
    const done = rows(paper, share.shareId);
    assert.equal(done.length, 2);
    assert.notEqual(done[1].upload_id, reserved.upload_id, 'the discarded reservation is retired');
    assert.equal(done[1].build_key, second.buildKey);
    assert.deepEqual(remote.snapshots.map(s => [s.version, s.status]), [[1, 'ready'], [2, 'failed'], [3, 'ready']]);
    const listed = (await paper.request('GET', '/api/projects/paper/shares')).body.shares[0] as PaperShare;
    assert.equal(listed.latest?.version, 3);
    assert.equal(listed.publishError, null);
  } finally { await paper.close(); }
});

test('a build whose cache is deleted while Papilot runs is read from its pin', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper();
  try {
    const built = await paper.build();
    const rect = await paper.wordRect(built.buildKey, 'zebra');
    const share = (await paper.request('POST', '/api/projects/paper/shares', { ...built, title: 'Draft' })).body as PaperShare;
    const reviewer = await new FakeReviewer(paper.server, FakeShareServer.token(share.directLinkUrl)).join('Ada');
    assert.equal((await reviewer.comment({ page: 0, rect, body: 'Is the zebra needed?' })).status, 201);
    // Pruning removes the build the workspace still shows, without a restart.
    fs.rmSync(paper.buildCache(), { recursive: true, force: true });
    assert.ok(paper.manuscripts.pdf('paper', built.buildKey).startsWith(path.join(paper.data, 'shares', 'pins')));
    const synced = await paper.request('POST', `/api/projects/paper/shares/${share.shareId}/sync`);
    assert.equal(synced.status, 200, JSON.stringify(synced.body));
    const [note] = paper.store.annotations('paper').filter(item => item.share);
    assert.match(note.quote, /zebra/);
    assert.deepEqual(note.source?.lines, [3, 3]);
  } finally { await paper.close(); }
});

test('removing a paper stops its links and forgets their secrets, uploads and pins', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper();
  try {
    const first = await paper.build();
    const share = (await paper.request('POST', '/api/projects/paper/shares', { ...first, title: 'Draft' })).body as PaperShare;
    fs.appendFileSync(path.join(paper.root, 'paper/sections/intro.tex'), '\nA second version.\n');
    const second = await paper.build();
    paper.server.fault('PUT', /\/pdf$/, 'fail');
    await paper.request('POST', `/api/projects/paper/shares/${share.shareId}/publish`, second);
    assert.equal(rows(paper, share.shareId).at(-1)!.state, 'reserved');
    const pins = path.join(paper.data, 'shares', 'pins');
    assert.ok(fs.readdirSync(pins).length);

    const removed = await paper.request('POST', '/api/projects/paper/remove');
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    const remote = paper.server.shares.get(share.shareId)!;
    await until(() => remote.status === 'revoked');
    for (const table of ['shares', 'share_snapshots', 'share_comment_notes'])
      assert.equal((paper.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n, 0, table);
    await until(() => fs.readdirSync(pins).every(folder => !fs.readdirSync(path.join(pins, folder)).length));
    // Starting again never finishes an upload for a paper that is gone.
    const before = paper.server.requests.length;
    await paper.restart(false);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(paper.server.requests.length, before);
    assert.equal(remote.snapshots.at(-1)!.status, 'pending');
  } finally { await paper.close(); }
});

test('startup forgets shares of a paper removed before cleanup existed', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper();
  try {
    const first = await paper.build();
    const share = (await paper.request('POST', '/api/projects/paper/shares', { ...first, title: 'Draft' })).body as PaperShare;
    fs.appendFileSync(path.join(paper.root, 'paper/sections/intro.tex'), '\nA second version.\n');
    const second = await paper.build();
    paper.server.fault('PUT', /\/pdf$/, 'fail');
    await paper.request('POST', `/api/projects/paper/shares/${share.shareId}/publish`, second);
    // The paper's rows went, but its shares stayed behind.
    paper.store.db.prepare('DELETE FROM projects WHERE id=?').run('paper');
    const remote = paper.server.shares.get(share.shareId)!;
    await paper.restart(false);
    await until(() => !(paper.store.db.prepare('SELECT 1 FROM shares').get()));
    assert.equal(remote.snapshots.at(-1)!.status, 'pending', 'no upload is finished for a removed paper');
    await until(() => remote.status === 'revoked');
  } finally { await paper.close(); }
});

test('pins are released when creating a link fails, and kept while an upload is being staged', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper();
  try {
    const built = await paper.build();
    const pins = path.join(paper.data, 'shares', 'pins');
    const pinned = () => fs.existsSync(pins) ? fs.readdirSync(pins).flatMap(folder => fs.readdirSync(path.join(pins, folder))) : [];
    paper.server.fault('POST', /^\/v1\/client\/shares$/, 'fail', { status: 503 });
    assert.equal((await paper.request('POST', '/api/projects/paper/shares', { ...built, title: 'Draft' })).status, 503);
    await until(() => !pinned().length);

    // A pin being staged survives a cleanup that runs meanwhile.
    const release = paper.service['options'].pins.hold('paper', built.buildKey);
    const pin = await paper.service['options'].pins.pin('paper', paper.manuscripts.pinSource('paper', built.buildKey)!);
    await paper.service.releasePins('paper');
    assert.ok(fs.existsSync(pin.pdf));
    release();
    await paper.service.releasePins('paper');
    assert.ok(!fs.existsSync(pin.pdf));
  } finally { await paper.close(); }
});

test('the manuscript tells the local workspace whether the paper has links to pull, and tells nobody else', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper();
  try {
    const first = await paper.build();
    // A paper never shared: the workspace has nothing to pull and asks nothing more.
    let manuscript = await paper.request('GET', '/api/projects/paper/manuscript');
    assert.equal(manuscript.status, 200);
    assert.deepEqual(manuscript.body.shareSync, { pullable: false, deferred: 0 });
    const created = await paper.request('POST', '/api/projects/paper/shares', { ...first, title: 'Draft', expiresInDays: 7 });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    manuscript = await paper.request('GET', '/api/projects/paper/manuscript');
    assert.deepEqual(manuscript.body.shareSync, { pullable: true, deferred: 0 });
    // A visitor from another machine (here: another host header) gets no share state.
    const visitor = await paper.app.inject({ url: '/api/projects/paper/manuscript', headers: { host: 'laptop.tailnet.ts.net:7274', origin: 'http://laptop.tailnet.ts.net:7274' } });
    if (visitor.statusCode === 200) assert.equal(visitor.json().shareSync, undefined);
  } finally {
    await paper.close();
  }
});
