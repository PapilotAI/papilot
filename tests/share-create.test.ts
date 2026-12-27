import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { FakeReviewer, FakeShareServer } from './fixtures/share-server.ts';
import { latexAvailable, sharePaper } from './fixtures/share-paper.ts';
import type { PaperShare } from '../src/shared.ts';

const skip = !latexAvailable && 'needs latexmk and pdflatex';
type Paper = Awaited<ReturnType<typeof sharePaper>>;
type Row = { share_id: string; build_key: string; build: string; sha256: string; byte_size: number; page_count: number; uploaded_at: number | null; upload_error: string | null };
const row = (paper: Paper, shareId: string) => paper.store.db.prepare('SELECT * FROM share_links WHERE share_id=?').get(shareId) as unknown as Row | undefined;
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
    assert.equal(share.uploadError, null);
    assert.ok(share.linkUrl?.startsWith(paper.server.origin + '/s/#'));
    // The development bearer, never a Connect token, creates the share.
    assert.equal(paper.server.requests.find(r => r.path === '/v1/client/shares')?.authorization, 'Bearer papilot-share-dev');
    const remote = paper.server.shares.get(share.shareId)!, stored = row(paper, share.shareId)!;
    assert.equal(remote.pdf!.bytes.subarray(0, 5).toString(), '%PDF-');
    assert.deepEqual([remote.pdf!.sha256, remote.pdf!.byteSize, remote.pdf!.pageCount], [stored.sha256, stored.byte_size, 1]);
    assert.equal(createHash('sha256').update(fs.readFileSync(paper.manuscripts.pdf('paper', first.buildKey))).digest('hex'), stored.sha256);
    assert.equal(uploads(paper), 1);

    // The upload fails: the link exists, but is not offered until its PDF is there.
    paper.server.fault('PUT', /\/pdf$/, 'fail', { status: 503 });
    let second = await create(paper, first, 'Second');
    assert.equal(second.linkUrl, null);
    assert.equal(second.uploading, false, 'nothing is uploading');
    assert.match(second.uploadError || '', /busy/);
    const retried = await paper.request('POST', `/api/projects/paper/shares/${second.shareId}/upload`);
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    second = retried.body as PaperShare;
    assert.ok(second.linkUrl);
    assert.equal(second.uploadError, null);
    assert.equal(paper.server.shares.get(second.shareId)!.pdf!.sha256, stored.sha256);
    // Uploaded, another retry sends nothing.
    const sent = uploads(paper);
    assert.equal((await paper.request('POST', `/api/projects/paper/shares/${second.shareId}/upload`)).status, 200);
    assert.equal(uploads(paper), sent);

    // The upload lands but its answer is lost, then Papilot restarts: startup
    // sends the same PDF again, which the service answers as stored.
    paper.server.fault('PUT', /\/pdf$/, 'drop');
    const third = await create(paper, first, 'Third');
    assert.equal(third.linkUrl, null);
    assert.ok(paper.server.shares.get(third.shareId)!.pdf, 'the service has the PDF');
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
    assert.equal(paper.server.shares.get(share.shareId)!.pdf!.sha256, sha);
  } finally { await paper.close(); }
});

test('the shared build stays in the build cache through cleanup and a restart, and comments find their source lines', { skip, timeout: 300_000 }, async () => {
  const paper = await sharePaper();
  try {
    const built = await paper.build();
    const rect = await paper.wordRect(built.buildKey, 'zebra');
    const share = await create(paper, built);
    const folder = (JSON.parse(row(paper, share.shareId)!.build) as { folder: string }).folder;
    assert.ok(fs.existsSync(path.join(paper.buildCache(), folder, 'result.json')), 'the shared PDF is a build in the paper\'s cache');
    assert.deepEqual(kept(paper), [folder]);

    const reviewer = await new FakeReviewer(paper.server, FakeShareServer.token(share.linkUrl!)).join('Ada');
    assert.equal((await reviewer.comment({ page: 0, rect, body: 'Is the zebra needed?', quote: 'untrusted quote' })).status, 201);

    // The author keeps writing after sharing: three lines above the passage,
    // then a few more builds, none of which a note or a link is on.
    const intro = path.join(paper.root, 'paper/sections/intro.tex');
    fs.writeFileSync(intro, 'Added one.\nAdded two.\nAdded three.\n' + fs.readFileSync(intro, 'utf8'));
    await paper.build();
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
    assert.ok(folders().includes(folder), 'the shared build is kept');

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
    assert.equal((await reviewer.comment({ page: 0, rect, body: 'Is the zebra needed?', quote: 'untrusted quote' })).status, 201);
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
    for (const table of ['share_links', 'share_link_notes']) assert.equal(count(paper, table), 0, table);
    await until(() => !kept(paper).length);
    // Starting again never finishes an upload for a paper that is gone.
    const before = paper.server.requests.length;
    await paper.restart(false);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(paper.server.requests.length, before);
    assert.equal(paper.server.shares.get(pending.shareId)!.pdf, null);
  } finally { await paper.close(); }
});

test('a paper moved to another folder keeps its shared builds, and comments still land on the shared PDF', { skip, timeout: 300_000 }, async () => {
  const paper = await sharePaper();
  try {
    const first = await paper.build();
    const share = await create(paper, first);
    const zebra = await paper.wordRect(first.buildKey, 'zebra');
    const [folder] = kept(paper);
    assert.ok(folder);
    // The folder moves, cache and all, and the paper is pointed at its new place.
    const moved = path.join(path.dirname(paper.root), 'moved');
    fs.renameSync(paper.root, moved);
    const changed = await paper.request('POST', '/api/projects/paper/path', { path: moved });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    const cache = path.join(moved, '.git/papilot/cache/builds');
    const build = JSON.parse(row(paper, share.shareId)!.build) as { pdf: string; root?: string; cache: string; folder: string };
    assert.deepEqual([fs.realpathSync(build.cache), build.folder], [fs.realpathSync(cache), folder]);
    assert.ok(fs.existsSync(build.pdf), 'the recorded PDF is where the build is now');
    const pinned = () => JSON.parse(fs.readFileSync(path.join(cache, 'pinned-share.json'), 'utf8')) as string[];
    assert.deepEqual(pinned(), [folder]);

    // After a restart, a comment still lands on the shared PDF, with the text it marks.
    // Its source lines are not found: the build's SyncTeX names the folder it was compiled in.
    await paper.restart();
    const ada = await new FakeReviewer(paper.server, FakeShareServer.token(share.linkUrl!)).join('Ada');
    await ada.comment({ page: 0, rect: zebra, body: 'After the move.' });
    assert.equal((await paper.request('POST', '/api/projects/paper/shares/sync')).body.failed, 0);
    const [note] = paper.store.annotations('paper', true).filter(item => item.share?.shareId === share.shareId);
    assert.deepEqual([note.comment, note.key, note.quote], ['After the move.', first.buildKey, 'zebra']);
    // A link for a newer PDF at the new place keeps the earlier link's build too.
    fs.appendFileSync(path.join(moved, 'paper/sections/intro.tex'), '\nWritten after the move.\n');
    const next = await paper.manuscripts.runBuild('paper', moved, { wait: true });
    assert.equal(next?.status, 'ready', next?.error ?? undefined);
    await create(paper, { document: next!.document!, buildKey: next!.key! }, 'After the move');
    assert.equal(pinned().length, 2);
    assert.ok(pinned().includes(folder));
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
    const [folder] = kept(paper);
    assert.ok(folder);
    // Stopped 31 days ago: the service has purged it, so its secrets go and its build is no longer kept for it.
    paper.store.db.prepare("UPDATE share_links SET status='revoked', ended_at=? WHERE share_id=?").run(Date.now() - 31 * 86_400_000, share.shareId);
    assert.deepEqual((await paper.request('GET', '/api/projects/paper/shares')).body.shares, []);
    assert.equal(count(paper, 'share_links'), 0);
    await until(() => !kept(paper).length);

    // The paper's rows went, but a share stayed behind.
    paper.server.fault('PUT', /\/pdf$/, 'fail');
    const left = await create(paper, first, 'Left behind');
    paper.store.db.prepare('DELETE FROM projects WHERE id=?').run('paper');
    const remote = paper.server.shares.get(left.shareId)!;
    await paper.restart(false);
    await until(() => !count(paper, 'share_links'));
    await until(() => remote.status === 'revoked');
    assert.equal(remote.pdf, null, 'no upload is finished for a removed paper');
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
