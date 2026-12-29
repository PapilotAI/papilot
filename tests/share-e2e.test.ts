// End to end against the real share service: infra/relay's development
// server (the Share Worker handler on PGlite with a filesystem object store),
// a real LaTeX paper and the app's own share routes. A reviewer comments
// through the guest API as the viewer does; the author's Papilot pulls the
// comments into notes with source lines, follows edits, renames and deletes,
// shares a newer PDF with another link, still places comments on the first
// PDF after a restart, shows a reviewer who signs in with their address, and
// still pulls once a share is stopped. A second test opens the link in the
// built viewer in a real browser, and signs in there.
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
  ShareAccountView, ShareGuestComment, ShareGuestView, ShareParticipantClaimResponse, ShareParticipantCreateResponse, ShareRect, ShareSessionCreateResponse,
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
    async comment(rect: ShareRect, body: string, kind: 'delete' | 'point' | null = null) {
      const clientId = randomUUID();
      const created = await call<ShareGuestComment>('PUT', `/comments/${clientId}`, { kind, page: 0, rect, rects: [rect], quote: '', body });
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
    const shareId: string = created.body.shareId;
    const linkToken = String(created.body.linkUrl).split('#')[1]!;
    assert.match(linkToken, /^[A-Za-z0-9_-]{22}$/);
    assert.equal(created.body.linkUrl, `${shareServer.origin}/#${linkToken}`);
    assert.equal(created.body.uploading, false, 'the link is offered once the PDF is uploaded');

    // The reviewer opens the link: the share, then the PDF the author saw.
    const ada = reviewer(shareServer.origin, linkToken);
    const view = await ada.call<ShareGuestView>('GET', '/share');
    assert.equal(view.status, 200);
    assert.equal(view.body.title, 'Careful review');
    assert.equal(view.body.pdf?.pageCount, 1);
    const firstPdf = fs.readFileSync(paper.manuscripts.keptBuild('paper', first.buildKey)!.pdf);
    const download = () => fetch(`${shareServer.origin}/api/s/pdf`, { headers: { 'X-Share-Token': linkToken } });
    const pdf = await download();
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers.get('cache-control'), 'private, no-store');
    assert.ok(Buffer.from(await pdf.arrayBuffer()).equals(firstPdf), 'the reviewer gets the PDF the author shared');

    await ada.join('Prof. Ada');
    const zebra = await ada.comment(await paper.wordRect(first.buildKey, 'zebra'), 'Which zebra?');
    const closing = await ada.comment(await paper.wordRect(first.buildKey, 'closes'), '', 'delete');

    // The author's Papilot pulls both into notes on the shared build, with source lines.
    const sync = async () => {
      const synced = await paper.request('POST', '/api/projects/paper/shares/sync');
      assert.equal(synced.status, 200, JSON.stringify(synced.body));
      assert.equal(synced.body.failed, 0, JSON.stringify(synced.body));
      return synced.body as { synced: number; failed: number; changes: number };
    };
    await sync();
    const notes = (id = shareId) => paper.store.annotations('paper').filter(note => note.share?.shareId === id);
    const byComment = (commentId: string, id = shareId) => notes(id).find(note => note.share!.commentId === commentId);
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
    assert.equal((await sync()).changes, 0);
    assert.equal(notes().length, 2);

    // The reviewer edits one comment, renames themself and deletes the other.
    const mark = { kind: zebra.kind, page: zebra.page, rect: zebra.rect, rects: zebra.rects, quote: zebra.quote };
    const edited = await ada.call<ShareGuestComment>('PUT', `/comments/${zebra.clientId}`, { ...mark, body: 'Which zebra do you mean?' });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.commentId, zebra.commentId);
    // Saving the same text again is a retry: it records no change.
    assert.equal((await ada.call('PUT', `/comments/${zebra.clientId}`, { ...mark, body: 'Which zebra do you mean?' })).status, 200);
    assert.equal((await ada.call('PATCH', '/participants/me', { displayName: 'Ada Lovelace' })).status, 200);
    assert.equal((await ada.call('DELETE', `/comments/${closing.clientId}`)).status, 204);
    assert.equal((await ada.call<{ code: string }>('PUT', `/comments/${closing.clientId}`, { ...mark, kind: 'delete', body: 'back' })).body.code, 'deleted');
    await sync();
    zebraNote = byComment(zebra.commentId)!;
    assert.equal(zebraNote.comment, 'Which zebra do you mean?');
    assert.equal(zebraNote.author?.name, 'Ada Lovelace');
    assert.ok(!paper.store.annotations('paper').some(note => note.id === closingNote.id && !note.deletedAt), 'the deleted comment\'s note is gone');
    assert.equal((await sync()).changes, 0, 'the repeated save recorded no change');

    // The author edits the paper. The first link keeps its PDF; the newer one gets its own link.
    fs.writeFileSync(path.join(paper.root, 'paper/sections/intro.tex'), fs.readFileSync(path.join(paper.root, 'paper/sections/intro.tex'), 'utf8').replace('A final paragraph', 'One last paragraph'));
    const second = await paper.build();
    assert.notEqual(second.buildKey, first.buildKey);
    assert.ok(Buffer.from(await (await download()).arrayBuffer()).equals(firstPdf), 'a link\'s PDF never changes');
    const newer = await paper.request('POST', '/api/projects/paper/shares', { ...second, title: 'Second round', expiresInDays: 7 });
    assert.equal(newer.status, 200, JSON.stringify(newer.body));
    const grace = reviewer(shareServer.origin, String(newer.body.linkUrl).split('#')[1]!);
    await grace.join('Grace');
    const lastRect = await paper.wordRect(second.buildKey, 'last');
    const finalRect = await paper.wordRect(first.buildKey, 'final');

    // After a restart both shared builds are still where their shares recorded them.
    await paper.restart();
    const lastComment = await grace.comment(lastRect, 'Keep "final".');
    const finalComment = await ada.comment(finalRect, 'Or "closing"?');
    await sync();
    const lastNote = byComment(lastComment.commentId, newer.body.shareId)!;
    assert.equal(lastNote.key, second.buildKey);
    assert.equal(lastNote.author?.name, 'Grace');
    assert.match(lastNote.quote, /last/);
    assert.deepEqual(lastNote.source?.lines, [5, 5]);
    const finalNote = byComment(finalComment.commentId)!;
    assert.equal(finalNote.key, first.buildKey);
    assert.match(finalNote.quote, /final/);
    assert.deepEqual(finalNote.source?.lines, [5, 5], 'the first shared build still maps to source');

    // A build cache deleted by hand costs the source lines, never the comment.
    await paper.restart();
    fs.rmSync(paper.buildCache(), { recursive: true, force: true });
    await paper.restart();
    const orphan = await ada.comment(finalRect, 'Still here?');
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
    const listed = async () => (await paper.request('GET', '/api/projects/paper/shares')).body.shares.find((share: { shareId: string }) => share.shareId === shareId).reviewers;
    assert.deepEqual((await listed()).map((who: { displayName: string; email?: string }) => [who.displayName, who.email]), [['Ada Lovelace', 'ada@example.org']]);
    assert.deepEqual(byComment(zebra.commentId)!.author, { id: zebraNote.author!.id, name: 'Ada Lovelace', kind: 'guest', email: 'ada@example.org' });
    assert.equal((await ada.call<ShareGuestComment>('PUT', `/comments/${zebra.clientId}`, { ...mark, body: 'Which zebra, exactly?' })).status, 200, 'her comments are hers to edit with the session');

    // On another device she commented as a guest before signing in. Its comments join her account's, and the
    // author's note follows them to her.
    const laptop = reviewer(shareServer.origin, linkToken);
    await laptop.join('A. L.');
    const fromLaptop = await laptop.comment(finalRect, 'Written on the laptop.');
    await sync();
    assert.equal(byComment(fromLaptop.commentId)!.author?.name, 'A. L.');
    assert.equal(byComment(fromLaptop.commentId)!.author?.email, undefined);
    assert.equal((await listed()).length, 2);
    assert.deepEqual((await laptop.signIn('Ada Byron', 'ada@example.org')).participant, { participantId: adaId, displayName: 'Ada Lovelace' });
    assert.deepEqual((await laptop.call<{ comments: ShareGuestComment[] }>('GET', '/comments')).body.comments.map(comment => comment.body).sort(),
      ['Or "closing"?', 'Still here?', 'Which zebra, exactly?', 'Written on the laptop.'].sort(), 'both devices see every comment of the account');
    await sync();
    assert.deepEqual(byComment(fromLaptop.commentId)!.author, { id: zebraNote.author!.id, name: 'Ada Lovelace', kind: 'guest', email: 'ada@example.org' });
    assert.equal(byComment(zebra.commentId)!.comment, 'Which zebra, exactly?');
    assert.deepEqual((await listed()).map((who: { displayName: string; email?: string; commentCount: number }) => [who.displayName, who.email, who.commentCount]), [['Ada Lovelace', 'ada@example.org', 4]]);
    assert.equal((await sync()).changes, 0);

    // Stopping the share ends the link at once; the author can still pull.
    const lateReviewer = await ada.comment(finalRect, 'One more thought.');
    const revoked = await paper.request('POST', `/api/projects/paper/shares/${shareId}/revoke`);
    assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
    assert.equal((await ada.call('GET', '/share')).status, 410);
    assert.equal((await download()).status, 410);
    assert.ok(byComment(lateReviewer.commentId), 'the final pull after stopping brought in the last comment');
    assert.equal((await grace.call('GET', '/share')).status, 200, 'the other link still works');
  } finally {
    await paper.close();
    await shareServer.close();
  }
});

// The share server serves the built viewer at its root, as the Share Worker does.
const viewerMissing = missing || (fs.existsSync(path.resolve('dist-share/index.html')) ? false : 'the share viewer is not built (npm run build:share)');

test('a reviewer comments in the built viewer and the author\'s notes point at what they marked', { skip: required ? false : viewerMissing, timeout: 600_000 }, async t => {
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

    // The author's note carries the text, the reviewer and the source line of what was selected.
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

    // An edit in the viewer reaches the same note.
    await cards.getByRole('button', { name: /^Edit note \d+$/ }).click();
    await cards.locator('textarea').fill('Which zebra do you mean?');
    await cards.locator('textarea').press('Enter');
    await expect(cards.locator('.pdf-note-text')).toHaveText('Which zebra do you mean?');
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

    // Signing in from the reviewer's name goes to the service's provider and back. The comments are the
    // account's from then on, and the author sees the address with them.
    await page.locator('.share-name-chip').click();
    await name.getByRole('button', { name: 'Continue with an account' }).click();
    await page.getByLabel('Name').fill('Ada Byron');
    await page.getByLabel('Email address').fill('ada@example.org');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(cards.locator('.pdf-note-text')).toHaveText(['Which zebra do you mean?', 'Add a figure here.']);
    await expect(page.locator('.share-name-chip > span:last-child')).toHaveText('Prof. Ada');
    assert.equal(new URL(page.url()).search, '', 'the provider\'s answer is out of the address');
    assert.equal(new URL(page.url()).hash, new URL(created.body.linkUrl).hash);
    await page.locator('.share-name-chip').click();
    await expect(name).toContainText('Signed in as ada@example.org');
    await name.getByRole('button', { name: 'Close' }).click();
    await sync();
    assert.deepEqual(notes().map(other => [other.author?.name, other.author?.email]), [['Prof. Ada', 'ada@example.org'], ['Prof. Ada', 'ada@example.org']]);

    // Deleting in the viewer removes the author's note.
    await cards.filter({ hasText: 'Add a figure here.' }).getByRole('button', { name: /^Delete note \d+$/ }).click();
    await expect(cards).toHaveCount(1);
    await sync();
    note = notes()[0]!;
    assert.deepEqual(notes().map(other => other.comment), ['Which zebra do you mean?']);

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
