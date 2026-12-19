// End to end against the real share service: infra/relay's development
// server (the Share Worker handler on PGlite with a filesystem object store),
// a real LaTeX paper and the app's own share routes. A reviewer comments
// through the guest API as the viewer does; the author's Papilot pulls the
// comments into notes with source lines, follows edits, renames and deletes,
// publishes a newer version, keeps working after the build cache is gone and
// the app restarts, and still pulls once the share is stopped.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { ShareGuestComment, ShareGuestView, ShareParticipantCreateResponse, ShareRect } from '../src/share-contract.ts';
import { latexAvailable, sharePaper } from './fixtures/share-paper.ts';

const relay = path.resolve('infra/relay');
const relayReady = fs.existsSync(path.join(relay, 'node_modules/@electric-sql/pglite'));
const missing = !latexAvailable ? 'LaTeX is not installed' : !relayReady ? 'infra/relay dependencies are not installed' : false;
// CI sets PAPILOT_REQUIRE_SHARE_E2E so a missing dependency fails the job
// instead of quietly skipping the only test against the real share service.
const required = process.env.PAPILOT_REQUIRE_SHARE_E2E === '1';
const skip = required ? false : missing;

async function freePort() {
  const server = net.createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function startShareServer() {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-share-dev-'));
  const port = await freePort(), origin = `http://127.0.0.1:${port}`;
  const child: ChildProcess = spawn(process.execPath, ['scripts/share-dev.ts'], {
    cwd: relay, env: { ...process.env, NODE_ENV: 'development', PAPILOT_SHARE_PORT: String(port), PAPILOT_SHARE_DATA: data }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Share dev server did not start:\n${output}`)), 60_000);
    const read = (chunk: Buffer) => { output += chunk; if (output.includes('listening')) { clearTimeout(timer); resolve(); } };
    child.stdout!.on('data', read); child.stderr!.on('data', read);
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`Share dev server exited (${code}):\n${output}`)); });
  });
  return {
    origin,
    async close() {
      child.removeAllListeners('exit');
      if (child.exitCode === null) { child.kill('SIGTERM'); await new Promise(resolve => child.once('exit', resolve)); }
      fs.rmSync(data, { recursive: true, force: true });
    },
  };
}

/** A reviewer browser: the link token, then its own participant token. */
function reviewer(origin: string, linkToken: string) {
  let participant = '';
  const call = async <T>(method: string, route: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const response = await fetch(`${origin}/api/s${route}`, {
      method,
      headers: { 'X-Share-Token': linkToken, ...(participant ? { 'X-Participant-Token': participant } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : null) as T };
  };
  return {
    call,
    async join(displayName: string) {
      const created = await call<ShareParticipantCreateResponse>('POST', '/participants', { displayName });
      assert.equal(created.status, 201);
      participant = created.body.participantToken;
    },
    async comment(snapshotId: string, rect: ShareRect, body: string, kind: 'delete' | 'point' | null = null) {
      const clientId = randomUUID();
      const created = await call<ShareGuestComment>('PUT', `/comments/${clientId}`, { snapshotId, kind, page: 0, rect, rects: [rect], quote: '', body });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      return created.body;
    },
  };
}

test('a reviewer comments through the real share service and the author pulls them into notes', { skip, timeout: 600_000 }, async () => {
  assert.equal(missing, false, `PAPILOT_REQUIRE_SHARE_E2E is set, but ${missing}`);
  const shareServer = await startShareServer();
  const paper = await sharePaper({ development: shareServer.origin });
  try {
    const first = await paper.build();
    const created = await paper.request('POST', '/api/projects/paper/shares', { ...first, title: 'Careful review', expiresInDays: 30 });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const share = created.body.share ?? created.body;
    const shareId: string = share.shareId;
    const linkToken = String(share.linkUrl).split('#')[1]!;
    // The development server is its own short origin; production links are https://papilot.ai/s/#….
    assert.match(linkToken, /^[A-Za-z0-9_-]{22}$/);
    assert.equal(share.linkUrl, `${shareServer.origin}/s/#${linkToken}`);
    assert.equal(share.directLinkUrl, `${shareServer.origin}/s/#${linkToken}`);

    // The reviewer opens the link: the share, then the PDF the author saw.
    const ada = reviewer(shareServer.origin, linkToken);
    const view = await ada.call<ShareGuestView>('GET', '/share');
    assert.equal(view.status, 200);
    assert.equal(view.body.title, 'Careful review');
    assert.equal(view.body.snapshot?.version, 1);
    const snapshotOne = view.body.snapshot!.snapshotId;
    const pdf = await fetch(`${shareServer.origin}/api/s/snapshots/${snapshotOne}/pdf`, { headers: { 'X-Share-Token': linkToken } });
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers.get('cache-control'), 'private, no-store');
    assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString('latin1'), '%PDF-');

    await ada.join('Prof. Ada');
    const zebra = await ada.comment(snapshotOne, await paper.wordRect(first.buildKey, 'zebra'), 'Which zebra?');
    const closing = await ada.comment(snapshotOne, await paper.wordRect(first.buildKey, 'closes'), '', 'delete');

    // The author's Papilot pulls both into notes on the shared build, with source lines.
    let synced = await paper.request('POST', `/api/projects/paper/shares/${shareId}/sync`);
    assert.equal(synced.status, 200, JSON.stringify(synced.body));
    const notes = () => paper.store.annotations('paper').filter(note => note.share?.shareId === shareId);
    const byComment = (commentId: string) => notes().find(note => note.share!.commentId === commentId);
    let zebraNote = byComment(zebra.commentId)!, closingNote = byComment(closing.commentId)!;
    assert.ok(zebraNote && closingNote, 'both comments became notes');
    assert.equal(zebraNote.key, first.buildKey);
    assert.equal(zebraNote.comment, 'Which zebra?');
    assert.deepEqual(zebraNote.author, { id: zebraNote.author!.id, name: 'Prof. Ada', kind: 'guest' });
    assert.match(zebraNote.quote, /zebra/);
    assert.equal(zebraNote.source?.file, 'paper/sections/intro.tex');
    assert.deepEqual(zebraNote.source?.lines, [3, 3]);
    assert.equal(closingNote.kind, 'delete');
    assert.deepEqual(closingNote.source?.lines, [5, 5]);

    // Pulling again changes nothing.
    synced = await paper.request('POST', `/api/projects/paper/shares/${shareId}/sync`);
    assert.equal(notes().length, 2);

    // The reviewer edits one comment, renames themself and deletes the other.
    const edited = await ada.call<ShareGuestComment>('PUT', `/comments/${zebra.clientId}`, { body: 'Which zebra do you mean?', baseRevision: zebra.revision });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal((await ada.call('PATCH', '/participants/me', { displayName: 'Ada Lovelace' })).status, 200);
    assert.equal((await ada.call('DELETE', `/comments/${closing.clientId}?revision=${closing.revision}`)).status, 204);
    synced = await paper.request('POST', `/api/projects/paper/shares/${shareId}/sync`);
    assert.equal(synced.status, 200, JSON.stringify(synced.body));
    zebraNote = byComment(zebra.commentId)!;
    assert.equal(zebraNote.comment, 'Which zebra do you mean?');
    assert.equal(zebraNote.author?.name, 'Ada Lovelace');
    assert.ok(!paper.store.annotations('paper').some(note => note.id === closingNote.id && !note.deletedAt), 'the deleted comment\'s note is gone');

    // The author edits the paper and publishes the newer PDF as version 2.
    fs.writeFileSync(path.join(paper.root, 'paper/sections/intro.tex'), fs.readFileSync(path.join(paper.root, 'paper/sections/intro.tex'), 'utf8').replace('A final paragraph', 'One last paragraph'));
    const second = await paper.build();
    assert.notEqual(second.buildKey, first.buildKey);
    const published = await paper.request('POST', `/api/projects/paper/shares/${shareId}/publish`, second);
    assert.equal(published.status, 200, JSON.stringify(published.body));
    const latest = await ada.call<ShareGuestView>('GET', '/share');
    assert.equal(latest.body.snapshot?.version, 2);
    const snapshotTwo = latest.body.snapshot!.snapshotId;
    const stale = await ada.call<{ code: string }>('PUT', `/comments/${randomUUID()}`, { snapshotId: snapshotOne, kind: null, page: 0, rect: [0.1, 0.1, 0.2, 0.12], rects: [], quote: '', body: 'late' });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'stale_snapshot');

    // Days later the build cache is pruned and Papilot restarts; both shared builds still resolve.
    const lastRect = await paper.wordRect(second.buildKey, 'last');
    await paper.restart();
    fs.rmSync(paper.buildCache(), { recursive: true, force: true });
    await paper.restart();
    const lastComment = await ada.comment(snapshotTwo, lastRect, 'Keep "final".');
    synced = await paper.request('POST', `/api/projects/paper/shares/${shareId}/sync`);
    assert.equal(synced.status, 200, JSON.stringify(synced.body));
    const lastNote = byComment(lastComment.commentId)!;
    assert.equal(lastNote.key, second.buildKey);
    assert.match(lastNote.quote, /last/);
    assert.deepEqual(lastNote.source?.lines, [5, 5]);
    const located = await paper.manuscripts.locate('paper', first.buildKey, 0, zebraNote.rect, zebraNote.rects);
    assert.deepEqual(located.source?.lines, [3, 3], 'the first shared build still maps to source after the cache is gone');

    // Stopping the share ends the link at once; the author can still pull.
    const lateReviewer = await ada.comment(snapshotTwo, lastRect, 'One more thought.');
    const revoked = await paper.request('POST', `/api/projects/paper/shares/${shareId}/revoke`);
    assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
    assert.equal((await ada.call('GET', '/share')).status, 410);
    assert.ok(byComment(lateReviewer.commentId), 'the final pull after stopping brought in the last comment');
  } finally {
    await paper.close();
    await shareServer.close();
  }
});
