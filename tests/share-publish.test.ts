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
