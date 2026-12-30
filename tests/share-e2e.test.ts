// End to end against the real share service: infra/relay's development
// server (the Share Worker handler on PGlite with a filesystem object store),
// a real LaTeX paper and the app's own share routes. A reviewer comments
// through the guest API as the viewer does and sends when ready; the author's
// Papilot has nothing before that, then pulls the sent comments into notes
// with source lines, follows sent edits and deletions, adds a newer PDF to the
// link as its next version and tells the service where the earlier comments
// sit in it, still places comments on the first PDF after a restart, shows a
// reviewer who signs in with their address, and still pulls once a share is
// stopped. A second test opens the link in the built viewer in a real browser,
// sends from there, follows the author to a newer version and signs in.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type {
  ShareAccountView, ShareGuestComment, ShareGuestCommentsResponse, ShareGuestView, ShareParticipantClaimResponse, ShareParticipantCreateResponse, ShareRect,
  ShareSendResponse, ShareSessionCreateResponse,
} from '../src/share-contract.ts';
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

/** A reviewer browser: the link token, then its own participant token, or the session of the account it signed in with. */
function reviewer(origin: string, linkToken: string) {
  let participant = '', session = '';
  const call = async <T>(method: string, route: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const response = await fetch(`${origin}/api/s${route}`, {
      method,
      headers: {
        'X-Share-Token': linkToken,
        ...(session ? { 'X-Account-Session': session } : participant ? { 'X-Participant-Token': participant } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : null) as T };
  };
  return {
    call,
    /**
     * Signs in as the viewer does: a PKCE request to the provider the service names, the code exchanged for a
     * session, and this browser's guest handed to the account. Returns the account, who it is on this share, and
     * the participant token the browser held.
     */
    async signIn(name: string, email: string) {
      const offered = await (await fetch(`${origin}/api/account`)).json() as ShareAccountView;
      assert.ok(offered.signIn, 'the service offers sign-in');
      const verifier = randomBytes(32).toString('base64url'), state = randomUUID();
      const authorize = new URL(offered.signIn.authorizeUrl);
      for (const [key, value] of Object.entries({
        response_type: 'code', client_id: offered.signIn.clientId, redirect_uri: `${origin}/`, scope: offered.signIn.scope, state,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', name, email,
      })) authorize.searchParams.set(key, value);
      const answer = await fetch(authorize, { redirect: 'manual' });
      assert.equal(answer.status, 302);
      const back = new URL(answer.headers.get('location')!);
      assert.equal(`${back.origin}${back.pathname}`, `${origin}/`);
      assert.equal(back.searchParams.get('state'), state);
      const created = await fetch(`${origin}/api/account/session`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: back.searchParams.get('code'), verifier }),
      });
      assert.equal(created.status, 201);
      const { sessionToken, account } = await created.json() as ShareSessionCreateResponse;
      const guestToken = participant;
      const claimed = await fetch(`${origin}/api/s/participants/claim`, {
        method: 'POST', headers: { 'X-Share-Token': linkToken, 'X-Account-Session': sessionToken, ...(guestToken ? { 'X-Participant-Token': guestToken } : {}) },
      });
      assert.equal(claimed.status, 200);
      session = sessionToken;
      return { account, participant: (await claimed.json() as ShareParticipantClaimResponse).participant, guestToken };
    },
    async join(displayName: string) {
      const created = await call<ShareParticipantCreateResponse>('POST', '/participants', { displayName });
      assert.equal(created.status, 201);
      participant = created.body.participantToken ?? '';
      assert.ok(participant, 'a guest is given a participant token');
    },
    /** Saves a comment on `version`. It is the reviewer's alone until `send()`. */
    async comment(rect: ShareRect, body: string, kind: 'delete' | 'point' | null = null, version = 1) {
      const clientId = randomUUID();
      const created = await call<ShareGuestComment>('PUT', `/comments/${clientId}`, { kind, page: 0, rect, rects: [rect], quote: '', body, version });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      assert.equal(created.body.pending, true);
      assert.equal(created.body.sentAt, null);
      return created.body;
    },
    async send() {
      const sent = await call<ShareSendResponse>('POST', '/send');
      assert.equal(sent.status, 200, JSON.stringify(sent.body));
      return sent.body;
    },
    async comments() {
      const listed = await call<ShareGuestCommentsResponse>('GET', '/comments');
      assert.equal(listed.status, 200, JSON.stringify(listed.body));
      return listed.body;
    },
  };
}

/** Polls until `read` answers something: placements reach the service after the pull or upload that computed them. */
async function eventually<T>(read: () => Promise<T | undefined | null | false>, what: string, timeout = 60_000): Promise<T> {
  for (const end = Date.now() + timeout; ;) {
    const value = await read();
    if (value) return value;
    assert.ok(Date.now() < end, `timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}
/** Two marks start at the same place on the page, give or take what a recompile moves a line. */
const near = (a: ShareRect, b: ShareRect) => Math.abs(a[0] - b[0]) < 0.02 && Math.abs(a[1] - b[1]) < 0.02;

test('a reviewer sends comments through the real share service and the author pulls them into notes', { skip, timeout: 600_000 }, async () => {
  assert.equal(missing, false, `PAPILOT_REQUIRE_SHARE_E2E is set, but ${missing}`);
  const shareServer = await startShareServer();
  const paper = await sharePaper({ development: shareServer.origin });
  try {
    const first = await paper.build();
    const created = await paper.request('POST', '/api/projects/paper/shares', { ...first, title: 'Careful review', expiresInDays: 30 });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const shareId: string = created.body.shareId;
    const linkToken = String(created.body.linkUrl).split('#')[1]!;
    assert.match(linkToken, /^[A-Za-z0-9_-]{22}$/);
    assert.equal(created.body.linkUrl, `${shareServer.origin}/#${linkToken}`);
    assert.equal(created.body.uploading, false, 'the link is offered once the PDF is uploaded');

    // The reviewer opens the link: the share with its one version, then the PDF the author saw.
    const ada = reviewer(shareServer.origin, linkToken);
    const view = await ada.call<ShareGuestView>('GET', '/share');
    assert.equal(view.status, 200);
    assert.equal(view.body.title, 'Careful review');
    assert.deepEqual(view.body.versions.map(version => [version.version, version.pdf.pageCount]), [[1, 1]]);
    const firstPdf = fs.readFileSync(paper.manuscripts.keptBuild('paper', first.buildKey)!.pdf);
    const download = (version?: number) => fetch(`${shareServer.origin}/api/s/pdf${version ? `?version=${version}` : ''}`, { headers: { 'X-Share-Token': linkToken } });
    const pdf = await download();
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers.get('cache-control'), 'private, no-store');
    assert.ok(Buffer.from(await pdf.arrayBuffer()).equals(firstPdf), 'the reviewer gets the PDF the author shared');

    await ada.join('Prof. Ada');
    const zebra = await ada.comment(await paper.wordRect(first.buildKey, 'zebra'), 'Which zebra?');
    const closing = await ada.comment(await paper.wordRect(first.buildKey, 'closes'), '', 'delete');

    const sync = async () => {
      const synced = await paper.request('POST', '/api/projects/paper/shares/sync');
      assert.equal(synced.status, 200, JSON.stringify(synced.body));
      assert.equal(synced.body.failed, 0, JSON.stringify(synced.body));
      return synced.body as { synced: number; failed: number; changes: number };
    };
    const notes = (id = shareId) => paper.store.annotations('paper').filter(note => note.share?.shareId === id);
    const live = (id = shareId) => notes(id).filter(note => !note.deletedAt);
    const byComment = (commentId: string, id = shareId) => notes(id).find(note => note.share!.commentId === commentId);
    const listed = async (id = shareId) => (await paper.request('GET', '/api/projects/paper/shares')).body.shares.find((share: { shareId: string }) => share.shareId === id).reviewers as { displayName: string; email?: string; commentCount: number }[];

    // Saved comments are the reviewer's alone: the author's Papilot gets no note and no reviewer.
    assert.equal((await sync()).changes, 0);
    assert.equal(notes().length, 0);
    assert.deepEqual(await listed(), []);

    // Sending delivers both at once, and the author's Papilot pulls them into notes on the shared build, with
    // source lines. A note's time is when the comments were sent.
    const sent = await ada.send();
    assert.equal(sent.changes, 2);
    assert.ok(sent.sentAt);
    assert.deepEqual(await ada.send(), { sentAt: null, changes: 0 }, 'a second send has nothing to deliver');
    await sync();
    let zebraNote = byComment(zebra.commentId)!, closingNote = byComment(closing.commentId)!;
    assert.ok(zebraNote && closingNote, 'both comments became notes');
    assert.equal(zebraNote.key, first.buildKey);
    assert.equal(zebraNote.comment, 'Which zebra?');
    assert.equal(zebraNote.createdAt, Date.parse(sent.sentAt));
    assert.deepEqual(zebraNote.author, { id: zebraNote.author!.id, name: 'Prof. Ada', kind: 'guest' });
    assert.match(zebraNote.quote, /zebra/);
    assert.equal(zebraNote.source?.file, 'paper/sections/intro.tex');
    assert.deepEqual(zebraNote.source?.lines, [3, 3]);
    assert.equal(closingNote.kind, 'delete');
    assert.deepEqual(closingNote.source?.lines, [5, 5]);
    assert.deepEqual((await listed()).map(who => [who.displayName, who.commentCount]), [['Prof. Ada', 2]]);

    // Pulling again changes nothing.
    assert.equal((await sync()).changes, 0);
    assert.equal(notes().length, 2);

    // The reviewer edits one comment, renames themself and deletes the other. The name is who they are and follows
    // at once; the edit and the deletion wait for the next send.
    const mark = { kind: zebra.kind, page: zebra.page, rect: zebra.rect, rects: zebra.rects, quote: zebra.quote, version: zebra.version };
    const edited = await ada.call<ShareGuestComment>('PUT', `/comments/${zebra.clientId}`, { ...mark, body: 'Which zebra do you mean?' });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.commentId, zebra.commentId);
    assert.equal(edited.body.pending, true);
    // Saving the same text again is a retry: it records no change.
    assert.equal((await ada.call('PUT', `/comments/${zebra.clientId}`, { ...mark, body: 'Which zebra do you mean?' })).status, 200);
    assert.equal((await ada.call('PATCH', '/participants/me', { displayName: 'Ada Lovelace' })).status, 200);
    assert.equal((await ada.call('DELETE', `/comments/${closing.clientId}`)).status, 204);
    assert.equal((await ada.comments()).unsentDeletions, 1);
    await sync();
    zebraNote = byComment(zebra.commentId)!;
    assert.equal(zebraNote.comment, 'Which zebra?', 'an edit that was not sent is not the author\'s to read');
    assert.equal(zebraNote.author?.name, 'Ada Lovelace');
    assert.ok(live().some(note => note.id === closingNote.id), 'a deletion that was not sent leaves the note');

    // Taking the deletion back before it is sent is nothing at all: the same comment, and no change for the author.
    const closingMark = { kind: closing.kind, page: closing.page, rect: closing.rect, rects: closing.rects, quote: closing.quote, version: closing.version };
    const restored = await ada.call<ShareGuestComment>('PUT', `/comments/${closing.clientId}`, { ...closingMark, body: '' });
    assert.equal(restored.status, 200, JSON.stringify(restored.body));
    assert.equal(restored.body.commentId, closing.commentId);
    assert.equal(restored.body.pending, false);
    assert.equal((await ada.comments()).unsentDeletions, 0);
    assert.equal((await ada.call('DELETE', `/comments/${closing.clientId}`)).status, 204);

    assert.equal((await ada.send()).changes, 2, 'the edit and the deletion');
    await sync();
    zebraNote = byComment(zebra.commentId)!;
    assert.equal(zebraNote.comment, 'Which zebra do you mean?');
    assert.ok(!live().some(note => note.id === closingNote.id), 'the deleted comment\'s note is gone');
    assert.equal((await ada.call<{ code: string }>('PUT', `/comments/${closing.clientId}`, { ...closingMark, body: 'back' })).body.code, 'deleted', 'a deletion the author has cannot be taken back');
    assert.equal((await sync()).changes, 0, 'the repeated save recorded no change');
    assert.deepEqual((await listed()).map(who => [who.displayName, who.commentCount]), [['Ada Lovelace', 1]]);

    // The author edits the paper while the reviewer has one more comment on the first PDF, sent, on a word the
    // edit removes.
    const finalRect = await paper.wordRect(first.buildKey, 'final');
    const finalComment = await ada.comment(finalRect, 'Or "closing"?');
    await ada.send();
    await sync();
    fs.writeFileSync(path.join(paper.root, 'paper/sections/intro.tex'), fs.readFileSync(path.join(paper.root, 'paper/sections/intro.tex'), 'utf8').replace('A final paragraph', 'One last paragraph'));
    const second = await paper.build();
    assert.notEqual(second.buildKey, first.buildKey);
    assert.ok(Buffer.from(await (await download()).arrayBuffer()).equals(firstPdf), 'a version\'s PDF never changes');

    // Updating the link adds the newer PDF as version 2. The link is the same, opens on the newest version and
    // still has the first.
    const updated = await paper.request('POST', `/api/projects/paper/shares/${shareId}/versions`, second);
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    const secondPdf = fs.readFileSync(paper.manuscripts.keptBuild('paper', second.buildKey)!.pdf);
    assert.deepEqual((await ada.call<ShareGuestView>('GET', '/share')).body.versions.map(version => version.version), [1, 2]);
    assert.ok(Buffer.from(await (await download()).arrayBuffer()).equals(secondPdf), 'the link opens on the newest version');
    assert.ok(Buffer.from(await (await download(1)).arrayBuffer()).equals(firstPdf), 'the first version can still be opened');
    assert.equal((await paper.request('POST', `/api/projects/paper/shares/${shareId}/versions`, second)).status >= 400, true, 'the PDF the link already shares is not another version');

    // The author's Papilot tells the service where the earlier comments sit in version 2: the zebra sentence is
    // where it was, and the word the edit removed has no place there.
    const own = async (commentId: string) => (await ada.comments()).comments.find(comment => comment.commentId === commentId)!;
    const zebraThere = await paper.wordRect(second.buildKey, 'zebra');
    const carried = await eventually(async () => (await own(zebra.commentId)).placements.find(place => place.version === 2), 'the zebra comment\'s place on version 2');
    assert.equal(carried.page, 0);
    assert.ok(near(carried.rect, zebraThere), `placed at ${carried.rect}, the word is at ${zebraThere}`);
    await sync();
    assert.deepEqual((await own(finalComment.commentId)).placements, []);
    assert.equal((await own(zebra.commentId)).version, 1, 'a placement does not move the comment');

    // A reviewer who still has version 1 open writes there after the update: the comment is accepted, becomes a
    // note on the first build, and is placed on version 2 by the pull that brought it in. One made on version 2
    // is a note on the second build and needs no place.
    const reviewersRect = await paper.wordRect(first.buildKey, 'Reviewers');
    const lastRect = await paper.wordRect(second.buildKey, 'last');
    const late = await ada.comment(reviewersRect, 'Written on the first version.');
    const lastComment = await ada.comment(lastRect, 'Keep "final".', null, 2);
    await ada.send();
    await sync();
    assert.equal(byComment(late.commentId)!.key, first.buildKey);
    assert.deepEqual(byComment(late.commentId)!.source?.lines, [3, 3]);
    const lastNote = byComment(lastComment.commentId)!;
    assert.equal(lastNote.key, second.buildKey);
    assert.match(lastNote.quote, /last/);
    assert.deepEqual(lastNote.source?.lines, [5, 5]);
    const lateThere = await eventually(async () => (await own(late.commentId)).placements.find(place => place.version === 2), 'the late comment\'s place on version 2');
    assert.ok(near(lateThere.rect, await paper.wordRect(second.buildKey, 'Reviewers')));
    assert.deepEqual((await own(lastComment.commentId)).placements, []);

    // Another link for the current PDF is still possible, with its own reviewers.
    const newer = await paper.request('POST', '/api/projects/paper/shares', { ...second, title: 'Second round', expiresInDays: 7 });
    assert.equal(newer.status, 200, JSON.stringify(newer.body));
    const grace = reviewer(shareServer.origin, String(newer.body.linkUrl).split('#')[1]!);
    await grace.join('Grace');

    // After a restart every shared build is still where its share recorded it.
    await paper.restart();
    const graceComment = await grace.comment(lastRect, 'Fine by me.');
    const finalAgain = await ada.comment(finalRect, 'Still "final" here.');
    await grace.send();
    await ada.send();
    await sync();
    const graceNote = byComment(graceComment.commentId, newer.body.shareId)!;
    assert.equal(graceNote.key, second.buildKey);
    assert.equal(graceNote.author?.name, 'Grace');
    assert.deepEqual(graceNote.source?.lines, [5, 5]);
    const finalNote = byComment(finalAgain.commentId)!;
    assert.equal(finalNote.key, first.buildKey);
    assert.match(finalNote.quote, /final/);
    assert.deepEqual(finalNote.source?.lines, [5, 5], 'the first shared build still maps to source');

    // A build cache deleted by hand costs the source lines, never the comment.
    await paper.restart();
    fs.rmSync(paper.buildCache(), { recursive: true, force: true });
    await paper.restart();
    const orphan = await ada.comment(finalRect, 'Still here?');
    await ada.send();
    await sync();
    const orphanNote = byComment(orphan.commentId)!;
    assert.equal(orphanNote.comment, 'Still here?');
    assert.equal(orphanNote.key, first.buildKey);
    assert.equal(orphanNote.page, 0);
    assert.equal(orphanNote.source ?? null, null);

    // Ada signs in. The guest her browser was becomes her account's participant: the same reviewer to the author,
    // now with her verified address, and the participant token stops working.
    const adaId = byComment(zebra.commentId)!.share!.participantId;
    const signedIn = await ada.signIn('Ada Byron', 'ada@example.org');
    assert.deepEqual(signedIn.account, { name: 'Ada Byron', email: 'ada@example.org' });
    assert.deepEqual(signedIn.participant, { participantId: adaId, displayName: 'Ada Lovelace' }, 'she keeps the name she chose here');
    const asGuest = { 'X-Share-Token': linkToken, 'X-Participant-Token': signedIn.guestToken };
    assert.equal((await fetch(`${shareServer.origin}/api/s/comments`, { headers: asGuest })).status, 404);
    await sync();
    assert.deepEqual((await listed()).map(who => [who.displayName, who.email]), [['Ada Lovelace', 'ada@example.org']]);
    assert.deepEqual(byComment(zebra.commentId)!.author, { id: zebraNote.author!.id, name: 'Ada Lovelace', kind: 'guest', email: 'ada@example.org' });
    assert.equal((await ada.call<ShareGuestComment>('PUT', `/comments/${zebra.clientId}`, { ...mark, body: 'Which zebra, exactly?' })).status, 200, 'her comments are hers to edit with the session');
    await ada.send();

    // On another device she commented as a guest before signing in. Until that device sends, the author knows
    // nothing of it. Its comments then join her account's, and the author's note follows them to her.
    const laptop = reviewer(shareServer.origin, linkToken);
    await laptop.join('A. L.');
    const fromLaptop = await laptop.comment(finalRect, 'Written on the laptop.');
    await sync();
    assert.equal((await listed()).length, 1, 'a reviewer who has not sent is not listed');
    await laptop.send();
    await sync();
    assert.equal(byComment(fromLaptop.commentId)!.author?.name, 'A. L.');
    assert.equal(byComment(fromLaptop.commentId)!.author?.email, undefined);
    assert.equal((await listed()).length, 2);
    assert.deepEqual((await laptop.signIn('Ada Byron', 'ada@example.org')).participant, { participantId: adaId, displayName: 'Ada Lovelace' });
    const everything = ['Keep "final".', 'Or "closing"?', 'Still "final" here.', 'Still here?', 'Which zebra, exactly?', 'Written on the first version.', 'Written on the laptop.'];
    assert.deepEqual((await laptop.comments()).comments.map(comment => comment.body).sort(), everything, 'both devices see every comment of the account');
    await sync();
    assert.deepEqual(byComment(fromLaptop.commentId)!.author, { id: zebraNote.author!.id, name: 'Ada Lovelace', kind: 'guest', email: 'ada@example.org' });
    assert.equal(byComment(zebra.commentId)!.comment, 'Which zebra, exactly?');
    assert.deepEqual((await listed()).map(who => [who.displayName, who.email, who.commentCount]), [['Ada Lovelace', 'ada@example.org', everything.length]]);
    assert.equal((await sync()).changes, 0);

    // Stopping the share ends the link at once; the author can still pull what was sent. A comment that was not
    // sent ends with the link.
    const lateReviewer = await ada.comment(finalRect, 'One more thought.');
    await ada.send();
    const unsent = await ada.comment(finalRect, 'Never sent.');
    const revoked = await paper.request('POST', `/api/projects/paper/shares/${shareId}/revoke`);
    assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
    assert.equal((await ada.call('GET', '/share')).status, 410);
    assert.equal((await download()).status, 410);
    assert.equal((await download(1)).status, 410);
    assert.equal((await ada.call('POST', '/send')).status, 410);
    assert.ok(byComment(lateReviewer.commentId), 'the final pull after stopping brought in the last comment');
    assert.equal(byComment(unsent.commentId), undefined);
    assert.equal((await grace.call('GET', '/share')).status, 200, 'the other link still works');
  } finally {
    await paper.close();
    await shareServer.close();
  }
});

// The share server serves the built viewer at its root, as the Share Worker does.
const viewerMissing = missing || (fs.existsSync(path.resolve('dist-share/index.html')) ? false : 'the share viewer is not built (npm run build:share)');

test('a reviewer sends comments from the built viewer, the author\'s notes point at what they marked, and a newer version opens with them', { skip: required ? false : viewerMissing, timeout: 600_000 }, async t => {
  assert.equal(viewerMissing, false, `PAPILOT_REQUIRE_SHARE_E2E is set, but ${viewerMissing}`);
  const { chromium, expect } = createRequire(import.meta.url)('../engine/node_modules/@playwright/test') as typeof import('../engine/node_modules/@playwright/test/index.js');
  const browser = await chromium.launch({ channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true }).catch((error: unknown) => {
    if (required) throw error;
    return null;
  });
  if (!browser) return t.skip('no browser to open the viewer in');
  const shareServer = await startShareServer();
  const paper = await sharePaper({ development: shareServer.origin });
  try {
    const build = await paper.build();
    const created = await paper.request('POST', '/api/projects/paper/shares', { ...build, title: 'Careful review', expiresInDays: 30 });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const shareId: string = created.body.shareId;
    const sync = async () => {
      const synced = await paper.request('POST', '/api/projects/paper/shares/sync');
      assert.equal(synced.status, 200, JSON.stringify(synced.body));
      assert.equal(synced.body.failed, 0, JSON.stringify(synced.body));
    };
    const notes = () => paper.store.annotations('paper').filter(note => note.share?.shareId === shareId && !note.deletedAt);
    /** Presses Send in the comments panel and waits until the page says the author has everything. */
    const send = async () => {
      await page.locator('.share-send').getByRole('button', { name: 'Send', exact: true }).click();
      await expect(page.locator('.share-sent')).toHaveText('Sent to the author.');
      await expect(page.locator('.share-comment-unsent')).toHaveCount(0);
    };

    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'en-US' });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    const cards = page.locator('.note-list > li');
    const composer = page.locator('.pdf-note-compose .pdf-note-input');

    // The link the author copies opens the paper they shared.
    await page.goto(created.body.linkUrl);
    await expect(page.locator('.share-heading h1')).toHaveText('Careful review');
    const line = page.locator('.pdf-container .textLayer span', { hasText: 'zebra' });
    await expect(line).toBeVisible({ timeout: 30_000 });

    // A note on selected text asks for a name once, then is saved. The drag is the browser's own selection gesture.
    await line.hover();
    const text = (await line.boundingBox())!;
    await page.mouse.move(text.x + 0.5, text.y + text.height / 2);
    await page.mouse.down();
    await page.mouse.move(text.x + text.width - 0.5, text.y + text.height / 2, { steps: 8 });
    await page.mouse.up();
    await page.locator('.add-note').click();
    await composer.fill('Which zebra?');
    await composer.press('Enter');
    const name = page.locator('dialog.share-dialog[open]');
    await name.getByLabel('Name').fill('Prof. Ada');
    await name.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(cards).toHaveCount(1);
    await expect(cards.locator('.pdf-note-text')).toHaveText('Which zebra?');

    // The saved comment is marked as not sent, and the author has nothing of it.
    await expect(cards.locator('.share-comment-unsent')).toHaveText('Not sent');
    await sync();
    assert.equal(notes().length, 0);

    // After Send, the author's note carries the text, the reviewer and the source line of what was selected.
    await send();
    await sync();
    assert.equal(notes().length, 1);
    let note = notes()[0]!;
    assert.equal(note.key, build.buildKey);
    assert.equal(note.comment, 'Which zebra?');
    assert.equal(note.author?.name, 'Prof. Ada');
    assert.equal(note.author?.kind, 'guest');
    assert.match(note.quote, /zebra/);
    assert.equal(note.source?.file, 'paper/sections/intro.tex');
    assert.deepEqual(note.source?.lines, [3, 3]);

    // An edit in the viewer reaches the same note once it is sent.
    await cards.getByRole('button', { name: /^Edit note \d+$/ }).click();
    await cards.locator('textarea').fill('Which zebra do you mean?');
    await cards.locator('textarea').press('Enter');
    await expect(cards.locator('.pdf-note-text')).toHaveText('Which zebra do you mean?');
    await expect(cards.locator('.share-comment-unsent')).toHaveText('Edited, not sent');
    await sync();
    assert.equal(notes()[0]!.comment, 'Which zebra?');
    await send();
    await sync();
    assert.equal(notes().length, 1);
    assert.equal(notes()[0]!.id, note.id);
    assert.equal(notes()[0]!.comment, 'Which zebra do you mean?');

    // A sticky note placed on the page becomes a point note on that page.
    await page.locator('.pdf-container').evaluate(element => { element.scrollTop = 0; });
    await page.locator('.pdf-rail button[aria-label="Sticky note"]').click();
    const box = (await page.locator('.pdf-container .page[data-page-number="1"]').boundingBox())!;
    await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.3);
    await composer.fill('Add a figure here.');
    await composer.press('Enter');
    await expect(cards).toHaveCount(2);
    await send();
    await sync();
    const point = notes().find(other => other.id !== note.id)!;
    assert.equal(point.comment, 'Add a figure here.');
    assert.equal(point.kind, 'point');
    assert.equal(point.page, 0);
    fs.mkdirSync('test-results/share-e2e', { recursive: true });
    await page.screenshot({ path: 'test-results/share-e2e/viewer.png', animations: 'disabled' });

    // A reload is the same reviewer with the comments the service holds.
    await page.reload();
    await expect(cards.locator('.pdf-note-text')).toHaveText(['Which zebra do you mean?', 'Add a figure here.']);
    await expect(page.locator('.share-name-chip > span:last-child')).toHaveText('Prof. Ada');

    // Only the new tab visits the provider. The original paper picks up the account and claims its guest.
    await page.locator('.share-name-chip').click();
    const opened = page.context().waitForEvent('page');
    await name.getByRole('button', { name: 'Sign in', exact: true }).click();
    const login = await opened;
    await login.getByLabel('Name').fill('Ada Byron');
    await login.getByLabel('Email address').fill('ada@example.org');
    const closed = login.waitForEvent('close');
    await login.getByRole('button', { name: 'Sign in' }).click();
    await closed;
    await expect(name).not.toBeVisible();
    await expect.poll(() => page.evaluate(id => localStorage.getItem('papilot-share:' + id), shareId)).toBeNull();
    await expect(cards.locator('.pdf-note-text')).toHaveText(['Which zebra do you mean?', 'Add a figure here.']);
    await expect(page.locator('.share-name-chip > span:last-child')).toHaveText('Prof. Ada');
    assert.equal(new URL(page.url()).search, '', 'the provider\'s answer is out of the address');
    assert.equal(new URL(page.url()).hash, new URL(created.body.linkUrl).hash);
    await page.locator('.share-name-chip').click();
    await expect(name).toContainText('Signed in as ada@example.org');
    await name.getByRole('button', { name: 'Close' }).click();
    await sync();
    assert.deepEqual(notes().map(other => [other.author?.name, other.author?.email]), [['Prof. Ada', 'ada@example.org'], ['Prof. Ada', 'ada@example.org']]);

    // Deleting in the viewer removes the author's note once the deletion is sent.
    await cards.filter({ hasText: 'Add a figure here.' }).getByRole('button', { name: /^Delete note \d+$/ }).click();
    await expect(cards).toHaveCount(1);
    await sync();
    assert.equal(notes().length, 2);
    await send();
    await sync();
    note = notes()[0]!;
    assert.deepEqual(notes().map(other => other.comment), ['Which zebra do you mean?']);

    // The author adds a newer PDF to the link. The page says so the next time it looks and does not switch by
    // itself; opening the version shows the earlier comment where the author's Papilot found its passage.
    const intro = path.join(paper.root, 'paper/sections/intro.tex');
    fs.writeFileSync(intro, fs.readFileSync(intro, 'utf8').replace('A final paragraph', 'One last paragraph'));
    const newer = await paper.build();
    const updated = await paper.request('POST', `/api/projects/paper/shares/${shareId}/versions`, newer);
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    const looks = () => page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
    const notice = page.locator('.share-version-notice');
    await expect(async () => { await looks(); await expect(notice).toContainText('The author shared version 2.', { timeout: 1_000 }); }).toPass({ timeout: 30_000 });
    await expect(page.locator('.share-version select')).toHaveValue('1');
    await notice.getByRole('button', { name: 'Open version 2', exact: true }).click();
    await expect(page.locator('.share-version select')).toHaveValue('2');
    await expect(page.locator('.pdf-container .textLayer span', { hasText: 'last' }).first()).toBeVisible({ timeout: 30_000 });
    await expect(async () => { await looks(); await expect(cards.filter({ hasText: 'Which zebra do you mean?' })).toContainText('From version 1', { timeout: 1_000 }); }).toPass({ timeout: 60_000 });
    await page.screenshot({ path: 'test-results/share-e2e/viewer-version-2.png', animations: 'disabled' });

    // Once the author stops sharing, the link shows that and no paper.
    assert.equal((await paper.request('POST', `/api/projects/paper/shares/${shareId}/revoke`)).status, 200);
    await page.reload();
    await expect(page.getByRole('heading', { name: 'This share has ended' })).toBeVisible();
    await expect(page.locator('.pdf-container')).toHaveCount(0);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await paper.close();
    await shareServer.close();
  }
});
