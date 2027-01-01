import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { FakeReviewer, FakeShareServer } from './fixtures/share-server.ts';
import { INTRO, latexAvailable, sharePaper } from './fixtures/share-paper.ts';
import { ShareClient } from '../src/server/shares/client.ts';
import type { PaperShare } from '../src/shared.ts';

const skip = !latexAvailable && 'needs latexmk and pdflatex';
type Paper = Awaited<ReturnType<typeof sharePaper>>;
type Row = { share_id: string; version: number; build_key: string; build: string; sha256: string; byte_size: number; page_count: number; uploaded_at: number | null; upload_error: string | null };
/** A version of a share as this computer recorded it: the first, unless another is named. */
const row = (paper: Paper, shareId: string, version = 1) => paper.store.db.prepare('SELECT * FROM share_link_versions WHERE share_id=? AND version=?').get(shareId, version) as unknown as Row | undefined;
const count = (paper: Paper, table: string) => (paper.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
/** The build folders the paper's cache keeps for share links. */
const kept = (paper: Paper): string[] => {
  try { return JSON.parse(fs.readFileSync(path.join(paper.buildCache(), 'pinned-share.json'), 'utf8')); } catch { return []; }
};
const uploads = (paper: Paper) => paper.server.requests.filter(request => request.method === 'PUT' && request.path.endsWith('/pdf')).length;
const until = async (check: () => boolean, ms = 30_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 50))) if (check()) return;
  assert.fail('timed out');
};
const edit = (paper: Paper, text: string) => fs.appendFileSync(path.join(paper.root, 'paper/sections/intro.tex'), `\n${text}\n`);
/** The introduction with its passages moved down the page, and its last paragraph gone. */
const rewrite = (paper: Paper, lead = 'A paragraph written after sharing.') => fs.writeFileSync(path.join(paper.root, 'paper/sections/intro.tex'),
  `${lead}\n\n${INTRO.replace('A final paragraph closes the introduction.', 'The introduction ends here.')}`);
const update = (paper: Paper, shareId: string, built: { document: string; buildKey: string }) => paper.request('POST', `/api/projects/paper/shares/${shareId}/versions`, built);
const listed = async (paper: Paper) => (await paper.request('GET', '/api/projects/paper/shares')).body.shares as PaperShare[];
const pdfSha = (paper: Paper, buildKey: string) => createHash('sha256').update(fs.readFileSync(paper.manuscripts.pdf('paper', buildKey))).digest('hex');
const create = async (paper: Paper, built: { document: string; buildKey: string }, title = 'Draft') => {
  const created = await paper.request('POST', '/api/projects/paper/shares', { ...built, title });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  return created.body as PaperShare;
};

test('creating a link uploads the PDF shown once, and a failed or lost upload runs again from the same PDF, also after a restart', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper();
  try {
    const first = await paper.build();
    const created = await paper.request('POST', '/api/projects/paper/shares', { ...first, title: 'Draft for Ada', expiresInDays: 14 });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const share = created.body as PaperShare;
    assert.equal(share.buildKey, first.buildKey);
    assert.deepEqual([share.version, share.current, share.pendingVersion], [1, true, null]);
    assert.equal(share.uploadError, null);
    assert.ok(share.linkUrl?.startsWith(paper.server.origin + '/#'));
    // The development bearer, never a Connect token, creates the share.
    assert.equal(paper.server.requests.find(r => r.path === '/v1/client/shares')?.authorization, 'Bearer papilot-share-dev');
    const remote = paper.server.shares.get(share.shareId)!, stored = row(paper, share.shareId)!;
    // The PDF is the link's version 1, and the only one.
    assert.deepEqual(remote.versions.map(version => version.version), [1]);
    assert.equal(remote.versions[0].bytes.subarray(0, 5).toString(), '%PDF-');
    assert.deepEqual(remote.versions[0].pdf, { sha256: stored.sha256, byteSize: stored.byte_size, pageCount: 1 });
    assert.equal(createHash('sha256').update(fs.readFileSync(paper.manuscripts.pdf('paper', first.buildKey))).digest('hex'), stored.sha256);
    assert.equal(uploads(paper), 1);
    assert.equal(paper.server.requests.find(request => request.method === 'PUT')?.path, `/api/author/shares/${share.shareId}/versions/1/pdf`);

    // The upload fails: the link exists, but is not offered until its PDF is there.
    paper.server.fault('PUT', /\/pdf$/, 'fail', { status: 503 });
    let second = await create(paper, first, 'Second');
    assert.equal(second.linkUrl, null);
    assert.equal(second.uploading, false, 'nothing is uploading');
    assert.equal(second.pendingVersion, 1);
    assert.match(second.uploadError || '', /busy/);
    const retried = await paper.request('POST', `/api/projects/paper/shares/${second.shareId}/upload`);
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    second = retried.body as PaperShare;
    assert.ok(second.linkUrl);
    assert.equal(second.uploadError, null);
    assert.equal(second.pendingVersion, null);
    assert.equal(paper.server.shares.get(second.shareId)!.versions[0].pdf.sha256, stored.sha256);
    // Uploaded, another retry sends nothing.
    const sent = uploads(paper);
    assert.equal((await paper.request('POST', `/api/projects/paper/shares/${second.shareId}/upload`)).status, 200);
    assert.equal(uploads(paper), sent);

    // The upload lands but its answer is lost, then Papilot restarts: startup
    // sends the same PDF again, which the service answers as stored.
    paper.server.fault('PUT', /\/pdf$/, 'drop');
    const third = await create(paper, first, 'Third');
    assert.equal(third.linkUrl, null);
    assert.equal(paper.server.shares.get(third.shareId)!.versions.length, 1, 'the service has the PDF');
    const before = uploads(paper);
    await paper.restart();
    await until(() => Boolean(row(paper, third.shareId)?.uploaded_at));
    assert.equal(uploads(paper), before + 1);
    assert.equal(row(paper, third.shareId)!.upload_error, null);

    // After the restart nothing is compiled yet; then only the PDF shown can be shared.
    assert.equal((await paper.request('POST', '/api/projects/paper/shares', { ...first, title: 'Fourth' })).status, 409);
    assert.equal((await paper.build()).buildKey, first.buildKey);
    const other = await paper.request('POST', '/api/projects/paper/shares', { ...first, buildKey: 'ffffffffffffffff', title: 'Fourth' });
    assert.deepEqual([other.status, other.body.error], [409, 'The PDF shown has changed. Check it, then share it.']);
    // A link that would open somewhere other than the share service is refused,
    // and the share the service made for it is stopped there.
    paper.server.linkOrigin = 'https://elsewhere.example';
    const elsewhere = await paper.request('POST', '/api/projects/paper/shares', { ...first, title: 'Fourth' });
    assert.equal(elsewhere.status, 502, JSON.stringify(elsewhere.body));
    paper.server.linkOrigin = undefined;
    assert.equal(count(paper, 'share_links'), 3);
    assert.deepEqual([...paper.server.shares.values()].filter(remote => remote.title === 'Fourth').map(remote => remote.status), ['revoked']);
    // A paper that does not compile has no PDF to wait for.
    edit(paper, '\\input{no-such-file}');
    const failed = await paper.manuscripts.runBuild('paper', paper.root, { wait: true });
    assert.equal(failed?.status, 'failed');
    const broken = await paper.request('POST', '/api/projects/paper/shares', { ...first, title: 'Fifth' });
    assert.deepEqual([broken.status, broken.body.error], [409, 'The paper did not compile. Fix the errors, then share it.']);
    assert.equal(paper.server.shares.size, 4, 'nothing was asked of the service');
  } finally { await paper.close(); }
});

test('updating a link uploads the PDF shown as its next version, and refuses what is not one', { skip, timeout: 300_000 }, async () => {
  const paper = await sharePaper();
  try {
    const first = await paper.build();
    const share = await create(paper, first);
    const remote = paper.server.shares.get(share.shareId)!;
    // The same PDF is no new version.
    const same = await update(paper, share.shareId, first);
    assert.deepEqual([same.status, same.body.error], [409, 'This link already shares this PDF.']);

    // The author keeps writing: the link says the PDF shown is not the one it shares.
    rewrite(paper);
    const second = await paper.build();
    assert.notEqual(second.buildKey, first.buildKey);
    assert.deepEqual((await listed(paper)).map(item => [item.version, item.current, item.buildKey]), [[1, false, first.buildKey]]);
    // Only the PDF the author sees, of the link's own document, becomes a version: the checks creation has.
    const stale = await update(paper, share.shareId, first);
    assert.deepEqual([stale.status, stale.body.error], [409, 'The PDF shown has changed. Check it, then share it.']);
    const other = await update(paper, share.shareId, { ...second, document: 'appendix/main.tex' });
    assert.deepEqual([other.status, other.body.error], [400, 'This link shares another document of this paper.']);
    assert.equal((await update(paper, share.shareId, { document: second.document, buildKey: '' })).status, 400);
    assert.equal((await update(paper, 'shr_unknown', second)).status, 404);
    assert.equal(uploads(paper), 1, 'nothing was uploaded for a refused update');

    const updated = await update(paper, share.shareId, second);
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    const now = updated.body as PaperShare;
    assert.deepEqual([now.version, now.current, now.buildKey, now.pendingVersion, now.uploadError], [2, true, second.buildKey, null, null]);
    assert.equal(now.linkUrl, share.linkUrl, 'the link stays the same');
    assert.equal(paper.server.requests.at(-1)!.path, `/api/author/shares/${share.shareId}/versions/2/pdf`);
    // The service has both PDFs, each as it was shared, and this computer one row per version.
    assert.deepEqual(remote.versions.map(version => [version.version, version.pdf.sha256]), [[1, pdfSha(paper, first.buildKey)], [2, pdfSha(paper, second.buildKey)]]);
    assert.deepEqual([1, 2].map(version => [row(paper, share.shareId, version)!.build_key, row(paper, share.shareId, version)!.sha256, Boolean(row(paper, share.shareId, version)!.uploaded_at)]),
      [[first.buildKey, remote.versions[0].pdf.sha256, true], [second.buildKey, remote.versions[1].pdf.sha256, true]]);
    assert.equal(count(paper, 'share_links'), 1);
    // Both builds stay in the cache for the link.
    const folders = [1, 2].map(version => (JSON.parse(row(paper, share.shareId, version)!.build) as { folder: string }).folder);
    assert.equal(new Set(folders).size, 2);
    assert.deepEqual(kept(paper).sort(), [...folders].sort());

    // A paper that does not compile has no PDF to update the link with.
    edit(paper, '\\input{no-such-file}');
    assert.equal((await paper.manuscripts.runBuild('paper', paper.root, { wait: true }))?.status, 'failed');
    const broken = await update(paper, share.shareId, second);
    assert.deepEqual([broken.status, broken.body.error], [409, 'The paper did not compile. Fix the errors, then share it.']);
    // An ended link takes no version.
    rewrite(paper, 'A third draft.');
    const third = await paper.build();
    assert.equal((await paper.request('POST', `/api/projects/paper/shares/${share.shareId}/revoke`)).status, 200);
    const ended = await update(paper, share.shareId, third);
    assert.deepEqual([ended.status, ended.body.error], [410, 'Sharing has ended for this link. Create a new link to share this PDF.']);
    assert.equal(remote.versions.length, 2);
    assert.equal(count(paper, 'share_link_versions'), 2);
  } finally { await paper.close(); }
});

test('an update whose upload fails is recorded on its version and retried, and the link shares the version before it until then', { skip, timeout: 300_000 }, async () => {
  const paper = await sharePaper();
  try {
    const first = await paper.build();
    const share = await create(paper, first);
    const remote = paper.server.shares.get(share.shareId)!;
    rewrite(paper);
    const second = await paper.build();

    // The upload fails: the link still shares version 1, and says what is waiting.
    paper.server.fault('PUT', /\/pdf$/, 'fail', { status: 503 });
    const failed = await update(paper, share.shareId, second);
    assert.equal(failed.status, 200, JSON.stringify(failed.body));
    const waiting = failed.body as PaperShare;
    assert.deepEqual([waiting.version, waiting.buildKey, waiting.pendingVersion, waiting.uploading], [1, first.buildKey, 2, false]);
    assert.match(waiting.uploadError || '', /busy/);
    assert.equal(waiting.linkUrl, share.linkUrl, 'the link is still offered: reviewers open version 1');
    assert.deepEqual(remote.versions.map(version => version.version), [1]);
    assert.match(row(paper, share.shareId, 2)!.upload_error || '', /busy/);
    assert.equal(row(paper, share.shareId, 2)!.uploaded_at, null);
    // Its build is kept for the retry.
    assert.equal(kept(paper).length, 2);
    // While it waits, another update is refused: that upload is retried instead.
    rewrite(paper, 'A third draft.');
    const third = await paper.build();
    const sent = uploads(paper);
    const blocked = await update(paper, share.shareId, third);
    assert.deepEqual([blocked.status, blocked.body.error], [409, 'The last update of this link has not finished uploading. Retry that upload first.']);
    assert.equal(uploads(paper), sent);
    assert.equal(count(paper, 'share_link_versions'), 2);
    // A pull does not make it uploaded, and a comment on version 1 arrives meanwhile as before.
    const ada = await new FakeReviewer(paper.server, FakeShareServer.token(share.linkUrl!)).join('Ada');
    await ada.say({ page: 0, rect: await paper.wordRect(first.buildKey, 'zebra'), body: 'While the update waits.' });
    assert.deepEqual((await paper.request('POST', '/api/projects/paper/shares/sync')).body, { synced: 1, failed: 0, changes: 2 });
    await paper.service.settled();
    assert.equal((await listed(paper))[0].pendingVersion, 2);
    assert.deepEqual(paper.store.annotations('paper').filter(note => note.share).map(note => [note.comment, note.key]), [['While the update waits.', first.buildKey]]);
    // Nothing is placed for a version reviewers cannot open yet: no place is looked for, sent or recorded.
    assert.deepEqual(paper.server.placements(share.shareId), []);
    assert.equal(paper.server.requests.filter(request => request.path.endsWith('/placements')).length, 0);
    assert.deepEqual(paper.store.db.prepare('SELECT placed_version FROM share_link_notes WHERE share_id=?').all(share.shareId).map(note => note.placed_version), [0]);

    // Retry upload sends the PDF of that version, not the one shown now.
    const retried = await paper.request('POST', `/api/projects/paper/shares/${share.shareId}/upload`);
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.deepEqual([retried.body.version, retried.body.buildKey, retried.body.pendingVersion, retried.body.uploadError, retried.body.current], [2, second.buildKey, null, null, false]);
    assert.deepEqual(remote.versions.map(version => version.pdf.sha256), [pdfSha(paper, first.buildKey), pdfSha(paper, second.buildKey)]);
    await paper.service.settled();

    // An upload that lands with its answer lost, then a restart: startup sends that version again, answered as stored.
    paper.server.fault('PUT', /\/pdf$/, 'drop');
    const lost = await update(paper, share.shareId, third);
    assert.deepEqual([lost.status, lost.body.version, lost.body.pendingVersion], [200, 2, 3]);
    assert.equal(remote.versions.length, 3, 'the service has the PDF');
    const before = uploads(paper);
    await paper.restart();
    await until(() => Boolean(row(paper, share.shareId, 3)?.uploaded_at));
    assert.equal(uploads(paper), before + 1);
    assert.equal(paper.server.requests.filter(request => request.path.endsWith('/versions/3/pdf')).length, 2);
    assert.equal(remote.versions.length, 3);
    await paper.service.settled();

    // The account's storage is full: the update waits, and the message says what the author can do.
    rewrite(paper, 'A fourth draft.');
    const fourth = await paper.build();
    paper.server.storageLimit = 1;
    const full = await update(paper, share.shareId, fourth);
    assert.deepEqual([full.status, full.body.version, full.body.pendingVersion], [200, 3, 4]);
    assert.equal(full.body.uploadError, 'Your shared PDFs have reached the storage limit (1 GB). Stop sharing links you no longer need: their PDFs are deleted 30 days after a link ends.');
    assert.equal(remote.versions.length, 3);
    // With room again, the retry gets through.
    paper.server.storageLimit = 1024 ** 3;
    const roomy = await paper.request('POST', `/api/projects/paper/shares/${share.shareId}/upload`);
    assert.deepEqual([roomy.status, roomy.body.version, roomy.body.pendingVersion, roomy.body.current], [200, 4, null, true]);
    assert.equal(remote.versions.at(-1)!.pdf.sha256, pdfSha(paper, fourth.buildKey));
    await paper.service.settled();

    // An upload lost on the way is seen on the service by the next pull.
    rewrite(paper, 'A fifth draft.');
    const fifth = await paper.build();
    paper.server.fault('PUT', /\/pdf$/, 'drop');
    assert.equal((await update(paper, share.shareId, fifth)).body.pendingVersion, 5);
    assert.equal((await paper.request('POST', '/api/projects/paper/shares/sync')).body.failed, 0);
    assert.deepEqual((await listed(paper)).map(item => [item.version, item.pendingVersion, item.uploadError, item.buildKey]), [[5, null, null, fifth.buildKey]]);
    await paper.service.settled();
    // Each version that reviewers could open got the place of the comment made on version 1.
    assert.deepEqual(paper.server.placements(share.shareId).map(placed => placed.version), [2, 3, 4, 5]);
  } finally { await paper.close(); }
});

test('an upload whose answer was lost shows as uploaded after the next pull, and upload and sync errors are reported apart', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper();
  try {
    const built = await paper.build();
    const listed = async () => (await paper.request('GET', '/api/projects/paper/shares')).body.shares as PaperShare[];
    paper.server.fault('PUT', /\/pdf$/, 'fail', { status: 503 });
    const share = await create(paper, built);
    assert.match(share.uploadError || '', /busy/);
    // A successful pull does not clear the upload's error.
    assert.deepEqual((await paper.request('POST', '/api/projects/paper/shares/sync')).body, { synced: 1, failed: 0, changes: 0 });
    assert.equal((await listed())[0].lastError, null);
    assert.match((await listed())[0].uploadError || '', /busy/);
    // A failed pull leaves the upload's error alone too.
    paper.server.fault('GET', /\/changes$/, 'fail', { status: 503 });
    assert.equal((await paper.request('POST', '/api/projects/paper/shares/sync')).body.failed, 1);
    assert.match((await listed())[0].lastError || '', /busy/);
    assert.match((await listed())[0].uploadError || '', /busy/);
    // The retry lands but its answer is lost: the next pull sees the PDF on the service.
    paper.server.fault('PUT', /\/pdf$/, 'drop');
    assert.notEqual((await paper.request('POST', `/api/projects/paper/shares/${share.shareId}/upload`)).status, 200);
    assert.equal((await listed())[0].linkUrl, null);
    assert.deepEqual((await paper.request('POST', '/api/projects/paper/shares/sync')).body, { synced: 1, failed: 0, changes: 0 });
    const [done] = await listed();
    assert.ok(done.linkUrl);
    assert.equal(done.uploadError, null);
    assert.equal(done.lastError, null);
  } finally { await paper.close(); }
});

test('a version the service holds with another PDF is not taken as uploaded', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper();
  try {
    const first = await paper.build();
    const share = await create(paper, first);
    rewrite(paper);
    const second = await paper.build();
    // The update's upload fails, and the service gets another PDF under that number, sent with the share's key from elsewhere.
    paper.server.fault('PUT', /\/pdf$/, 'fail', { status: 503 });
    assert.equal((await update(paper, share.shareId, second)).body.pendingVersion, 2);
    const { author_key: key, share_origin: origin } = paper.store.db.prepare('SELECT author_key, share_origin FROM share_links WHERE share_id=?').get(share.shareId) as { author_key: string; share_origin: string };
    const other = Buffer.from('%PDF-1.7\nAnother PDF under the same number.\n'), otherSha = createHash('sha256').update(other).digest('hex');
    await new ShareClient().upload(origin, share.shareId, key, 2, other, otherSha, 1);
    assert.deepEqual(paper.server.shares.get(share.shareId)!.versions.map(version => [version.version, version.pdf.sha256]), [[1, pdfSha(paper, first.buildKey)], [2, otherSha]]);
    assert.notEqual(otherSha, row(paper, share.shareId, 2)!.sha256);
    // A pull finds version 2 there, but not with this computer's PDF: the update still waits here, and the link shares version 1.
    assert.deepEqual((await paper.request('POST', '/api/projects/paper/shares/sync')).body, { synced: 1, failed: 0, changes: 0 });
    const [waiting] = await listed(paper);
    assert.deepEqual([waiting.version, waiting.buildKey, waiting.pendingVersion], [1, first.buildKey, 2]);
    assert.equal(row(paper, share.shareId, 2)!.uploaded_at, null);
    // The retry is refused, and the link says why.
    const refused = 'This link already has another PDF as that version. Create a new link.';
    const retried = await paper.request('POST', `/api/projects/paper/shares/${share.shareId}/upload`);
    assert.deepEqual([retried.status, retried.body.error], [409, refused]);
    assert.deepEqual((await listed(paper)).map(item => [item.version, item.pendingVersion, item.uploadError]), [[1, 2, refused]]);
  } finally { await paper.close(); }
});

test('a link created while the PDF recompiles shares the build it was asked for', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper();
  try {
    const first = await paper.build();
    const sha = createHash('sha256').update(fs.readFileSync(paper.manuscripts.pdf('paper', first.buildKey))).digest('hex');
    // The author keeps writing: the paper recompiles while the service creates the link.
    let next = '';
    paper.server.afterRoute = async (method, route) => {
      if (method !== 'POST' || route !== '/v1/client/shares' || next) return;
      edit(paper, 'Written while sharing.');
      next = (await paper.build()).buildKey;
    };
    const share = await create(paper, first);
    paper.server.afterRoute = undefined;
    assert.ok(next && next !== first.buildKey);
    assert.equal(share.buildKey, first.buildKey, 'the link carries the PDF the author chose');
    assert.equal(paper.server.shares.get(share.shareId)!.versions[0].pdf.sha256, sha);
  } finally { await paper.close(); }
});

test('the build of every shared version stays in the build cache through cleanup and a restart, and comments find their source lines', { skip, timeout: 300_000 }, async () => {
  const paper = await sharePaper();
  try {
    const built = await paper.build();
    const rect = await paper.wordRect(built.buildKey, 'zebra');
    const share = await create(paper, built);
    const folder = (JSON.parse(row(paper, share.shareId)!.build) as { folder: string }).folder;
    assert.ok(fs.existsSync(path.join(paper.buildCache(), folder, 'result.json')), 'the shared PDF is a build in the paper\'s cache');
    assert.deepEqual(kept(paper), [folder]);

    const reviewer = await new FakeReviewer(paper.server, FakeShareServer.token(share.linkUrl!)).join('Ada');
    assert.equal((await reviewer.say({ page: 0, rect, body: 'Is the zebra needed?', quote: 'untrusted quote' }))[0].status, 201);

    // The author keeps writing after sharing: three lines above the passage, which become the link's
    // second version, then a few more builds, none of which a note or a link is on.
    const intro = path.join(paper.root, 'paper/sections/intro.tex');
    fs.writeFileSync(intro, 'Added one.\nAdded two.\nAdded three.\n' + fs.readFileSync(intro, 'utf8'));
    assert.equal((await update(paper, share.shareId, await paper.build())).status, 200);
    const newer = (JSON.parse(row(paper, share.shareId, 2)!.build) as { folder: string }).folder;
    assert.deepEqual(kept(paper).sort(), [folder, newer].sort());
    for (const text of ['Draft two.', 'Draft three.']) { edit(paper, text); await paper.build(); }
    const folders = () => fs.readdirSync(paper.buildCache(), { withFileTypes: true }).filter(entry => entry.isDirectory() && !entry.name.endsWith('.lock')).map(entry => entry.name);
    const earlier = folders();
    assert.ok(earlier.length >= 4);
    // Days later, after a restart, cleanup removes builds nothing needs.
    await paper.restart();
    const old = new Date(Date.now() - 5 * 86_400_000);
    for (const name of earlier) for (const file of [path.join(paper.buildCache(), name, 'result.json'), path.join(paper.buildCache(), name)]) fs.utimesSync(file, old, old);
    edit(paper, 'Draft four.');
    await paper.build();
    await until(() => folders().filter(name => earlier.includes(name)).length < earlier.length && !paper.manuscripts['pruning'].size);
    assert.ok(folders().includes(folder) && folders().includes(newer), 'the build of each version is kept');

    const synced = await paper.request('POST', '/api/projects/paper/shares/sync');
    assert.deepEqual(synced.body, { synced: 1, failed: 0, changes: 2 });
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
    // Re-anchoring finds the shared PDF by key, as for any note on an earlier build.
    const cached = await paper.manuscripts.cachedPdf(paper.root, built.buildKey);
    assert.ok(cached && fs.realpathSync(cached).startsWith(fs.realpathSync(path.join(paper.buildCache(), folder))), String(cached));
  } finally { await paper.close(); }
});

test('comments still arrive on their page when the shared build is gone', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper();
  try {
    const built = await paper.build();
    const rect = await paper.wordRect(built.buildKey, 'zebra');
    const share = await create(paper, built);
    const reviewer = await new FakeReviewer(paper.server, FakeShareServer.token(share.linkUrl!)).join('Ada');
    assert.equal((await reviewer.say({ page: 0, rect, body: 'Is the zebra needed?', quote: 'untrusted quote' }))[0].status, 201);
    // The cache is deleted by hand while Papilot is closed.
    await paper.restart();
    fs.rmSync(paper.buildCache(), { recursive: true, force: true });
    await paper.restart();
    assert.deepEqual((await paper.request('POST', '/api/projects/paper/shares/sync')).body, { synced: 1, failed: 0, changes: 2 });
    const [note] = paper.store.annotations('paper').filter(item => item.share);
    assert.deepEqual([note.comment, note.page, note.rect, note.key], ['Is the zebra needed?', 0, rect, built.buildKey]);
    assert.equal(note.source, null);
    assert.equal(note.quote, '', 'the reviewer\'s own quote is never taken for the PDF\'s text');
  } finally { await paper.close(); }
});

test('removing a paper stops its links and forgets their secrets and builds', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper();
  try {
    const first = await paper.build();
    const share = await create(paper, first);
    paper.server.fault('PUT', /\/pdf$/, 'fail');
    const pending = await create(paper, first, 'Not uploaded');
    assert.equal(kept(paper).length, 1);
    // Stopping the links does not depend on the list of kept builds: when that
    // cannot be written, they are stopped all the same.
    const revokes = () => paper.server.requests.filter(request => request.method === 'POST' && request.path.endsWith('/revoke')).length;
    paper.manuscripts.keepShared = async () => { throw new Error('read-only'); };
    await paper.service.removed(paper.service.rowsOf('paper'));
    delete (paper.manuscripts as { keepShared?: unknown }).keepShared;
    assert.deepEqual([share, pending].map(item => paper.server.shares.get(item.shareId)!.status), ['revoked', 'revoked']);
    assert.equal(revokes(), 2);

    const removed = await paper.request('POST', '/api/projects/paper/remove');
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    const remote = paper.server.shares.get(share.shareId)!;
    await until(() => revokes() === 4);
    assert.equal(remote.status, 'revoked');
    for (const table of ['share_links', 'share_link_versions', 'share_link_notes']) assert.equal(count(paper, table), 0, table);
    await until(() => !kept(paper).length);
    // Starting again never finishes an upload for a paper that is gone.
    const before = paper.server.requests.length;
    await paper.restart(false);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(paper.server.requests.length, before);
    assert.deepEqual(paper.server.shares.get(pending.shareId)!.versions, []);
  } finally { await paper.close(); }
});

test('a paper moved to another folder keeps the builds of every shared version, and comments still land on them', { skip, timeout: 300_000 }, async () => {
  const paper = await sharePaper();
  try {
    const first = await paper.build();
    const share = await create(paper, first);
    const zebra = await paper.wordRect(first.buildKey, 'zebra');
    // The link has two versions, each with a build of its own.
    rewrite(paper);
    const second = await paper.build();
    assert.equal((await update(paper, share.shareId, second)).status, 200);
    const folders = [1, 2].map(version => (JSON.parse(row(paper, share.shareId, version)!.build) as { folder: string }).folder);
    assert.deepEqual(kept(paper).sort(), [...folders].sort());
    // The folder moves, cache and all, and the paper is pointed at its new place.
    const moved = path.join(path.dirname(paper.root), 'moved');
    fs.renameSync(paper.root, moved);
    const changed = await paper.request('POST', '/api/projects/paper/path', { path: moved });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    const cache = path.join(moved, '.git/papilot/cache/builds');
    for (const version of [1, 2]) {
      const build = JSON.parse(row(paper, share.shareId, version)!.build) as { pdf: string; root?: string; cache: string; folder: string };
      assert.deepEqual([fs.realpathSync(build.cache), build.folder], [fs.realpathSync(cache), folders[version - 1]], `version ${version}`);
      assert.ok(fs.existsSync(build.pdf) && fs.realpathSync(build.pdf).startsWith(fs.realpathSync(cache)), `the recorded PDF of version ${version} is where the build is now`);
    }
    const pinned = () => JSON.parse(fs.readFileSync(path.join(cache, 'pinned-share.json'), 'utf8')) as string[];
    assert.deepEqual(pinned().sort(), [...folders].sort());

    // After a restart, a comment on the first version still lands on its PDF, with the text it marks, and is
    // found in the second from both PDFs where they are now.
    // Its source lines are not found: the build's SyncTeX names the folder it was compiled in.
    await paper.restart();
    const ada = await new FakeReviewer(paper.server, FakeShareServer.token(share.linkUrl!)).join('Ada');
    await ada.say({ page: 0, rect: zebra, body: 'After the move.', version: 1 });
    assert.equal((await paper.request('POST', '/api/projects/paper/shares/sync')).body.failed, 0);
    await paper.service.settled();
    const [note] = paper.store.annotations('paper', true).filter(item => item.share?.shareId === share.shareId);
    assert.deepEqual([note.comment, note.key, note.quote], ['After the move.', first.buildKey, 'zebra']);
    assert.deepEqual(paper.server.placements(share.shareId).map(placed => placed.version), [2]);
    // A link for a newer PDF at the new place keeps the earlier link's build too.
    fs.appendFileSync(path.join(moved, 'paper/sections/intro.tex'), '\nWritten after the move.\n');
    const next = await paper.manuscripts.runBuild('paper', moved, { wait: true });
    assert.equal(next?.status, 'ready', next?.error ?? undefined);
    await create(paper, { document: next!.document!, buildKey: next!.key! }, 'After the move');
    assert.equal(pinned().length, 3);
    assert.ok(folders.every(folder => pinned().includes(folder)));
  } finally { await paper.close(); }
});

test('a paper pointed at another copy of its folder keeps the shared build where it is', { skip, timeout: 300_000 }, async () => {
  const paper = await sharePaper();
  try {
    const first = await paper.build();
    const share = await create(paper, first);
    const before = row(paper, share.shareId)!.build;
    // A fresh clone has the paper and none of its builds; the first folder stays.
    const clone = path.join(path.dirname(paper.root), 'clone');
    execFileSync('git', ['clone', '--quiet', paper.root, clone]);
    const changed = await paper.request('POST', '/api/projects/paper/path', { path: clone });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.equal(row(paper, share.shareId)!.build, before);
    assert.ok(fs.existsSync((JSON.parse(before) as { pdf: string }).pdf), 'the recorded PDF is still there');
    assert.equal(kept(paper).length, 1, 'and its folder is still kept');
  } finally { await paper.close(); }
});

test('startup forgets shares of a paper whose rows are gone, and a share past the service\'s retention', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper();
  try {
    const first = await paper.build();
    const share = await create(paper, first);
    rewrite(paper);
    const second = await paper.build();
    assert.equal((await update(paper, share.shareId, second)).status, 200);
    assert.equal(kept(paper).length, 2, 'the build of each version is kept while the share lives');
    // Stopped 31 days ago: the service has purged it, so its secrets go and the builds of its versions are no longer kept for it.
    paper.store.db.prepare("UPDATE share_links SET status='revoked', ended_at=? WHERE share_id=?").run(Date.now() - 31 * 86_400_000, share.shareId);
    assert.deepEqual((await paper.request('GET', '/api/projects/paper/shares')).body.shares, []);
    assert.equal(count(paper, 'share_links') + count(paper, 'share_link_versions'), 0);
    await until(() => !kept(paper).length);

    // The paper's rows went, but a share stayed behind.
    paper.server.fault('PUT', /\/pdf$/, 'fail');
    const left = await create(paper, second, 'Left behind');
    paper.store.db.prepare('DELETE FROM projects WHERE id=?').run('paper');
    const remote = paper.server.shares.get(left.shareId)!;
    await paper.restart(false);
    await until(() => !count(paper, 'share_links'));
    await until(() => remote.status === 'revoked');
    assert.deepEqual(remote.versions, [], 'no upload is finished for a removed paper');
  } finally { await paper.close(); }
});

test('the manuscript tells the local workspace whether the paper has links to pull, and tells nobody else', { skip, timeout: 240_000 }, async () => {
  const paper = await sharePaper();
  try {
    const first = await paper.build();
    // A paper never shared: the workspace has nothing to pull and asks nothing more.
    let manuscript = await paper.request('GET', '/api/projects/paper/manuscript');
    assert.equal(manuscript.status, 200);
    assert.deepEqual(manuscript.body.shareSync, { pullable: false });
    await create(paper, first);
    manuscript = await paper.request('GET', '/api/projects/paper/manuscript');
    assert.deepEqual(manuscript.body.shareSync, { pullable: true });
    // Recompiling answers with the manuscript too. The workspace offers sharing
    // only where this state is present, so it must not go missing there.
    manuscript = await paper.request('POST', '/api/projects/paper/manuscript', {});
    assert.equal(manuscript.status, 200, JSON.stringify(manuscript.body));
    assert.deepEqual(manuscript.body.shareSync, { pullable: true });
    // A visitor from another machine (here: another host header) gets no share state.
    const visitor = await paper.app.inject({ url: '/api/projects/paper/manuscript', headers: { host: 'laptop.tailnet.ts.net:7274', origin: 'http://laptop.tailnet.ts.net:7274' } });
    if (visitor.statusCode === 200) assert.equal(visitor.json().shareSync, undefined);
  } finally {
    await paper.close();
  }
});
