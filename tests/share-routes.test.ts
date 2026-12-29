import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildApp, gitQueue } from '../src/server/app.ts';
import { ConnectService } from '../src/server/connect/service.ts';
import { deriveRemoteCsrf } from '../src/server/connect/remote-proxy.ts';
import { createRuntime } from '../src/server/runtime.ts';
import { loopbackOrigin, ShareClient, shareOrigin } from '../src/server/shares/client.ts';
import { isShareRoute, shareDevelopmentUrl } from '../src/server/shares/routes.ts';
import { SHARE_LIMITS, type ShareRect } from '../src/share-contract.ts';
import { FakeReviewer, FakeShareServer } from './fixtures/share-server.ts';

const LOCAL = { host: '127.0.0.1:7274', origin: 'http://127.0.0.1:7274', 'x-papilot-token': 'test' };

async function app(t: test.TestContext) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-share-routes-'));
  const runtime = await createRuntime(dataDir);
  runtime.store.saveProject({ id: 'paper', name: 'Paper', path: path.join(dataDir, 'paper'), createdAt: 1 });
  const listener = { kind: 'local' as const, port: 7274, publicOrigin: '', owner: '' };
  const connect = new ConnectService({ dataDir, version: 'test', getLocalOrigin: () => 'http://127.0.0.1:7274' });
  const forwarded: string[] = [];
  connect.remoteProxy.forward = (async (request: { url: string }, reply: { code(status: number): { send(): void } }) => { forwarded.push(request.url); reply.code(204).send(); }) as never;
  const server = await buildApp({ ...runtime, listener, connect, csrf: 'test', serialGit: gitQueue(), dist: null, version: 'test', shares: { development: null } });
  t.after(async () => {
    await connect.close(); await server.close(); runtime.workspace.close(); runtime.store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { server, connect, forwarded, runtime };
}

test('share routes answer only the local workspace and are never forwarded to a remote computer', async t => {
  const { server, connect, forwarded } = await app(t);
  const local = await server.inject({ url: '/api/projects/paper/shares', headers: LOCAL });
  assert.equal(local.statusCode, 200, local.body);
  assert.deepEqual(local.json(), { shares: [], available: true, development: false });
  assert.equal(local.headers['cache-control'], 'no-store');

  // A remote computer selected in this browser: rejected before the proxy, in every spelling.
  // The browser tab acts on the remote computer with that computer's CSRF token.
  const remote = { ...LOCAL, cookie: 'papilot_env=env_other_computer', 'x-papilot-env': 'env_other_computer', 'x-papilot-token': deriveRemoteCsrf('test', 'env_other_computer') };
  for (const url of [
    '/api/projects/paper/shares',
    '/api/projects/paper/shares/sync',
    '/api/projects/paper/shares/shr_x/upload',
    '/api/projects/paper/shares/shr_x/versions',
    '/api/projects/paper/%73hares/shr_x/versions',
    '/api/projects/paper/%73hares',
    '/api/projects/paper/%73hares/shr_x/revoke',
    '/api/projects/%70aper/shares?x=1',
    '/api/projects/paper/shares/',
  ]) {
    for (const method of ['GET', 'POST'] as const) {
      const response = await server.inject({ method, url, headers: remote, ...(method === 'POST' ? { payload: {} } : {}) });
      assert.equal(response.statusCode, 403, `${method} ${url} → ${response.body}`);
      assert.match(response.json().error, /Share links can only be managed/);
    }
  }
  // Encoded slashes and traversal never reach a route or the proxy either.
  for (const url of ['/api/projects/paper%2Fshares', '/api/projects/x/../paper/shares', '/api/%70rojects/paper/shares']) {
    const response = await server.inject({ url, headers: remote });
    assert.ok([400, 403, 404].includes(response.statusCode), `${url} → ${response.statusCode}`);
  }
  assert.deepEqual(forwarded, [], 'no share request reached the remote proxy');
  // Other workspace routes are still forwarded.
  await server.inject({ url: '/api/projects', headers: remote });
  assert.deepEqual(forwarded, ['/api/projects']);

  // Through a Connect tunnel, even with a valid session, the routes refuse.
  const tunnelHost = 'env-test.papilot.app';
  connect.tunnelHostname = () => tunnelHost;
  connect.authenticateRequest = () => ({ id: 's', tokenHash: 'h', kind: 'dpop', proofKeyThumbprint: 't', cloudUserId: 'user_1', createdAt: '', expiresAtMs: Date.now() + 60_000 });
  const tunneled = await server.inject({ url: '/api/projects/paper/shares', headers: { host: tunnelHost } });
  assert.equal(tunneled.statusCode, 403, tunneled.body);
  for (const url of ['/api/projects/paper/shares', '/api/projects/paper/shares/sync', '/api/projects/paper/shares/shr_x/versions', '/api/projects/paper/shares/shr_x/upload', '/api/projects/paper/shares/shr_x/revoke']) {
    const response = await server.inject({ method: 'POST', url, headers: { host: tunnelHost, authorization: 'DPoP x' }, payload: {} });
    assert.equal(response.statusCode, 403, `POST ${url} → ${response.body}`);
    assert.match(response.json().error, /Share links can only be managed/, url);
  }
  // A Tailscale visitor is not the local workspace either.
  const tailscale = await server.inject({ url: '/api/projects/paper/shares', headers: { ...LOCAL, 'tailscale-user-login': 'someone@example.com' } });
  assert.notEqual(tailscale.statusCode, 200);
});

test('creating a share needs a Connect sign-in when no development server is set', async t => {
  const { server } = await app(t);
  const response = await server.inject({ method: 'POST', url: '/api/projects/paper/shares', headers: LOCAL, payload: { document: 'main.tex', buildKey: 'abcdef0123456789', title: 'Draft', includeOAuth: true } });
  assert.equal(response.statusCode, 401, response.body);
  assert.equal(response.json().error, 'Sign in to Papilot Connect to share for review.');
});

test('the development share server is loopback http only and honored only from a Git checkout', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-share-root-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const checkout = path.join(base, 'checkout'), installed = path.join(base, 'installed');
  fs.mkdirSync(path.join(checkout, '.git'), { recursive: true });
  fs.mkdirSync(installed);
  assert.equal(shareDevelopmentUrl({ PAPILOT_SHARE_DEV_URL: 'http://127.0.0.1:8787' }, checkout), 'http://127.0.0.1:8787');
  assert.equal(shareDevelopmentUrl({ PAPILOT_SHARE_DEV_URL: 'http://localhost:8787/' }, checkout), 'http://localhost:8787');
  for (const value of ['https://127.0.0.1:8787', 'http://share.papilot.ai', 'http://127.0.0.1:8787/api', 'http://user:pw@127.0.0.1:1', 'http://10.0.0.2:80', 'not a url'])
    assert.equal(shareDevelopmentUrl({ PAPILOT_SHARE_DEV_URL: value }, checkout), null, value);
  // No installed Papilot has a .git beside its server, whatever else its environment says:
  // a desktop bundle, a package-managed install (which sets no bundle variable), npm or Nix.
  for (const root of [installed, '/opt/Papilot/resources/server', '/usr/lib/node_modules/papilot', '/nix/store/abc-papilot/lib/node_modules/papilot'])
    assert.equal(shareDevelopmentUrl({ PAPILOT_SHARE_DEV_URL: 'http://127.0.0.1:8787', PAPILOT_DESKTOP: '1', PAPILOT_DESKTOP_PACKAGE_UPDATES: '1' }, root), null, root);
  assert.equal(loopbackOrigin('http://[::1]:9/'), 'http://[::1]:9');
  // Relay's answer must name an https Share Worker; loopback http only in development.
  assert.equal(shareOrigin('https://share.papilot.ai/', false), 'https://share.papilot.ai');
  assert.throws(() => shareOrigin('http://share.papilot.ai', false));
  assert.throws(() => shareOrigin('http://127.0.0.1:9', false));
  assert.equal(shareOrigin('http://127.0.0.1:9', true), 'http://127.0.0.1:9');
  assert.ok(isShareRoute('/api/projects/paper/shares'));
  assert.ok(isShareRoute('/api/projects/:id/shares/:shareId/upload'));
  assert.ok(isShareRoute('/api/projects/:id/shares/:shareId/versions'));
  assert.ok(!isShareRoute('/api/projects/paper/sharesheet'));
});

test('the client sends the author key only as a bearer header and normalizes service errors', async () => {
  const server = await new FakeShareServer().start();
  try {
    const client = new ShareClient();
    const created = await client.create(server.origin, 'papilot-share-dev', { title: 'Draft' });
    await client.view(server.origin, created.shareId, created.authorKey);
    const seen = server.requests.at(-1)!;
    assert.equal(seen.authorization, `Bearer ${created.authorKey}`);
    const linkToken = FakeShareServer.token(created.linkUrl);
    assert.ok(server.requests.every(request => !request.path.includes(created.authorKey) && !request.path.includes(linkToken)));
    await assert.rejects(client.view(server.origin, created.shareId, 'wrong-key'), { statusCode: 404, code: 'not_found', message: 'This share no longer exists.' });
    await assert.rejects(client.create(server.origin, 'not-a-token', { title: 'Draft' }), { statusCode: 401, code: 'auth_invalid' });
    // No message of an upload names the key or the service's address.
    const pdf = Buffer.from('%PDF-1.7 test'), sha256 = createHash('sha256').update(pdf).digest('hex');
    await client.revoke(server.origin, created.shareId, created.authorKey);
    const error = await client.upload(server.origin, created.shareId, created.authorKey, 1, pdf, sha256, 1).then(() => new Error(), (e: Error) => e);
    assert.ok(!error.message.includes(created.authorKey) && !error.message.includes(server.origin));
  } finally { await server.close(); }
});

/** A share on a fake service, with the client's arguments that name it and PDFs to upload. */
async function served(t: test.TestContext) {
  const server = await new FakeShareServer().start();
  t.after(() => server.close());
  const client = new ShareClient();
  const created = await client.create(server.origin, 'papilot-share-dev', { title: 'Draft' });
  const pdf = (text: string) => {
    const bytes = Buffer.from(`%PDF-1.7 ${text}`);
    return { bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
  };
  const reviewer = (name: string) => new FakeReviewer(server, FakeShareServer.token(created.linkUrl)).join(name);
  return { server, client, shareId: created.shareId, at: [server.origin, created.shareId, created.authorKey] as const, pdf, reviewer };
}

test('a PDF is uploaded as the version after the latest, and a version never takes another PDF', async t => {
  const { server, client, at, pdf } = await served(t);
  const one = pdf('one'), two = pdf('two'), three = pdf('three');
  assert.deepEqual((await client.view(...at)).versions, [], 'no version before the first upload has finished');
  // The first version is 1: none further ahead, and no version 0.
  await assert.rejects(client.upload(...at, 2, one.bytes, one.sha256, 1), { statusCode: 400, code: 'invalid_request' });
  await assert.rejects(client.upload(...at, 0, one.bytes, one.sha256, 1), { statusCode: 400, code: 'invalid_request' });
  await assert.rejects(client.upload(...at, 1, one.bytes, 'f'.repeat(64), 1), { statusCode: 400, code: 'hash_mismatch' });
  const first = await client.upload(...at, 1, one.bytes, one.sha256, 2);
  assert.deepEqual(first, { version: 1, createdAt: first.createdAt, pdf: { byteSize: one.bytes.byteLength, sha256: one.sha256, pageCount: 2 } });
  assert.equal(server.requests.at(-1)!.path, `/api/author/shares/${at[1]}/versions/1/pdf`);
  // Its own PDF again is answered as stored, so an upload whose answer was lost can run again; another PDF is refused.
  assert.deepEqual(await client.upload(...at, 1, one.bytes, one.sha256, 2), first);
  await assert.rejects(client.upload(...at, 1, two.bytes, two.sha256, 1), { statusCode: 409, code: 'upload_conflict', message: 'This link already has another PDF as that version. Create a new link.' });
  const second = await client.upload(...at, 2, two.bytes, two.sha256, 1);
  assert.deepEqual([second.version, second.pdf.sha256], [2, two.sha256]);
  await assert.rejects(client.upload(...at, 4, three.bytes, three.sha256, 1), { statusCode: 400, code: 'invalid_request' });
  // The author reads every version, in order, and the first is still its own PDF.
  assert.deepEqual((await client.view(...at)).versions, [first, second]);
  assert.deepEqual(server.shares.get(at[1])!.versions.map(version => version.bytes.toString()), ['%PDF-1.7 one', '%PDF-1.7 two']);

  // A later version that does not fit in the account's storage is refused, and says what the author can do.
  server.storageLimit = one.bytes.byteLength + two.bytes.byteLength + three.bytes.byteLength - 1;
  await assert.rejects(client.upload(...at, 3, three.bytes, three.sha256, 1), { statusCode: 429, code: 'quota_exceeded', message: /Stop sharing links you no longer need/ });
  assert.equal((await client.view(...at)).versions.length, 2);
  server.storageLimit += 1;
  assert.equal((await client.upload(...at, 3, three.bytes, three.sha256, 1)).version, 3);
  // A new share holds room for its first PDF, so that one always fits; the account cannot make another share without room.
  server.storageLimit = 0;
  await assert.rejects(client.create(server.origin, 'papilot-share-dev', { title: 'No room' }), { statusCode: 429, code: 'quota_exceeded' });
  server.storageLimit = SHARE_LIMITS.storedBytesPerAccount;

  // An ended share takes no version; the author still reads it.
  await client.revoke(...at);
  const four = pdf('four');
  await assert.rejects(client.upload(...at, 4, four.bytes, four.sha256, 1), { statusCode: 410, code: 'revoked' });
  await assert.rejects(client.upload(...at, 1, one.bytes, one.sha256, 2), { statusCode: 410, code: 'revoked' });
  assert.deepEqual([(await client.view(...at)).status, (await client.view(...at)).versions.length], ['revoked', 3]);
  await client.revoke(...at);
});

test('the author reads only what reviewers sent, with the time of the send and no other', async t => {
  const { client, at, pdf, reviewer } = await served(t);
  const one = pdf('one'), two = pdf('two'), rect: ShareRect = [0.1, 0.1, 0.4, 0.2];
  await client.upload(...at, 1, one.bytes, one.sha256, 2);
  const ada = await reviewer('Ada'), ben = await reviewer('Ben');
  const draft = await ada.comment({ page: 1, rect, body: 'First thoughts', quote: 'a quote' });
  const dropped = await ada.comment({ page: 0, rect, body: 'Never mind' });
  assert.deepEqual([draft.status, draft.body.version, draft.body.pending, draft.body.sentAt], [201, 1, true, null]);
  await ada.rename('Ada L.');
  // Nothing of a reviewer who has not sent: not their name, not their comments, not that they exist.
  const feed = async (after = 0) => client.changes(...at, after, 500);
  assert.deepEqual((await client.view(...at)).participants, []);
  assert.deepEqual(await feed(), { changes: [], participants: [], cursor: 0, more: false });
  // A comment deleted before it was sent never reaches the author.
  await ada.remove(dropped.clientId);
  const sent = await ada.send();
  assert.equal(sent.changes, 1);
  assert.deepEqual(await ada.send(), { sentAt: null, changes: 0 }, 'sending again delivers nothing');
  const who = { participantId: ada.participantId, displayName: 'Ada L.', email: null };
  assert.deepEqual((await client.view(...at)).participants, [{ ...who, commentCount: 1 }]);
  const state = { kind: null, page: 1, rect, rects: [rect], quote: 'a quote', body: 'First thoughts', commentId: draft.body.commentId, participantId: ada.participantId, version: 1, sentAt: sent.sentAt, deleted: false };
  // The reviewer comes before their first comment, and a comment carries its version and the time it was sent: no other time.
  assert.deepEqual(await feed(), { changes: [{ type: 'participant', seq: 1, participant: who }, { type: 'comment', seq: 2, comment: state }], participants: [who], cursor: 2, more: false });

  // The author keeps what was sent while the reviewer rewrites it, on a newer version too.
  await client.upload(...at, 2, two.bytes, two.sha256, 1);
  assert.equal((await ada.edit(draft.clientId, 'Second thoughts')).status, 200);
  const late = await ada.comment({ page: 1, rect, body: 'Still on the first version', version: 1 });
  assert.deepEqual([late.status, late.body.version], [201, 1], 'a comment is taken on any version, also after a newer one exists');
  const fresh = await ada.comment({ page: 0, rect, body: 'On the new version' });
  assert.equal(fresh.body.version, 2, 'the link opens on the latest version');
  assert.equal((await ada.comment({ page: 1, rect, body: 'No such page', version: 2 })).status, 400);
  assert.equal((await ada.comment({ page: 0, rect, body: 'No such version', version: 3 })).status, 400);
  assert.deepEqual((await feed(2)).changes, []);
  assert.equal((await client.view(...at)).participants[0].commentCount, 1);
  const again = await ada.send();
  assert.equal(again.changes, 3);
  // In the order of the paper: version, then page.
  const changed = (await feed(2)).changes.map(change => change.type === 'comment' ? change.comment : null);
  assert.deepEqual((await feed(2)).changes.map(change => change.seq), [3, 4, 5]);
  assert.deepEqual(changed.map(comment => [comment?.version, comment?.sentAt]), [[1, again.sentAt], [1, again.sentAt], [2, again.sentAt]]);
  assert.deepEqual(changed.slice(0, 2).map(comment => comment?.body).sort(), ['Second thoughts', 'Still on the first version']);
  assert.equal(changed[2]?.body, 'On the new version');
  assert.equal((await client.view(...at)).participants[0].commentCount, 3);

  // A deletion reaches the author when it is sent, without the reviewer's words.
  await ada.remove(fresh.clientId);
  assert.deepEqual((await feed(5)).changes, []);
  assert.equal((await client.view(...at)).participants[0].commentCount, 3);
  const taken = await ada.send();
  assert.deepEqual((await feed(5)).changes, [{ type: 'comment', seq: 6, comment: { ...state, page: 0, quote: '', body: '', commentId: fresh.body.commentId, version: 2, sentAt: taken.sentAt, deleted: true } }]);
  assert.equal((await client.view(...at)).participants[0].commentCount, 2);
  // Nothing the author reads dates a reviewer's work.
  const read = JSON.stringify([await client.view(...at), await feed()]);
  for (const key of ['updatedAt', 'deletedAt', 'lastSeenAt', 'pending']) assert.ok(!read.includes(key), key);
  // Ben wrote nothing he sent: the author does not know of him.
  await ben.comment({ page: 0, rect, body: 'Unsent' });
  assert.deepEqual((await client.view(...at)).participants.map(reviewer => reviewer.displayName), ['Ada L.']);
});

test('a reviewer takes back a deletion the author does not have, and no other', async t => {
  const { client, at, pdf, reviewer } = await served(t);
  const one = pdf('one'), two = pdf('two'), rect: ShareRect = [0.1, 0.1, 0.4, 0.2], moved: ShareRect = [0.2, 0.5, 0.5, 0.6];
  await client.upload(...at, 1, one.bytes, one.sha256, 2);
  await client.upload(...at, 2, two.bytes, two.sha256, 1);
  const ada = await reviewer('Ada');
  const [kept, edited, gone] = await ada.say({ page: 1, rect, body: 'Keep this', quote: 'its words', version: 1 }, { page: 0, rect, body: 'Before', version: 1 }, { page: 0, rect, body: 'Going', version: 1 });
  const never = await ada.comment({ page: 0, rect, body: 'Never sent', version: 1 });
  await client.placements(...at, 2, [{ commentId: kept.body.commentId, page: 0, rect: moved, rects: [moved] }]);
  const { cursor } = await client.changes(...at, 0, 500), [mine] = (await ada.comments()).filter(comment => comment.clientId === kept.clientId);
  assert.equal(mine.placements.length, 1);

  // Deleted and not sent: the author still has the comment, so saving it again brings the same comment back.
  for (const made of [kept, edited, never]) assert.equal((await ada.remove(made.clientId)).status, 204);
  assert.deepEqual((await ada.comments()).map(comment => comment.clientId), [gone.clientId]);
  const back = await ada.edit(kept.clientId, 'Keep this');
  assert.equal(back.status, 200);
  // The same id, mark, version and placements, with the text the author has: nothing is pending.
  assert.deepEqual(back.body, { ...mine, updatedAt: back.body.updatedAt });
  assert.equal(back.body.pending, false);
  // With another text it is an edit of that comment.
  const changed = await ada.edit(edited.clientId, 'After');
  assert.deepEqual([changed.status, changed.body.commentId, changed.body.body, changed.body.pending], [200, edited.body.commentId, 'After', true]);
  const sent = await ada.send();
  assert.equal(sent.changes, 1, 'only the changed text is delivered');
  assert.deepEqual((await client.changes(...at, cursor, 500)).changes.map(change => change.type === 'comment' && [change.comment.commentId, change.comment.body, change.comment.deleted, change.comment.sentAt]),
    [[edited.body.commentId, 'After', false, sent.sentAt]]);
  assert.equal((await client.view(...at)).participants[0].commentCount, 3);

  // A comment the author never had, and one whose deletion was sent, are gone for good.
  await ada.remove(gone.clientId);
  assert.equal((await ada.send()).changes, 1);
  for (const made of [never, gone]) {
    const refused = await ada.edit(made.clientId, 'Back again');
    assert.deepEqual([refused.status, refused.body.code], [409, 'deleted']);
  }
  assert.deepEqual((await ada.comments()).map(comment => comment.clientId).sort(), [kept.clientId, edited.clientId].sort());
});

test('placements say where comments of other versions sit in a version, at most a hundred a request', async t => {
  const { server, client, shareId, at, pdf, reviewer } = await served(t);
  const one = pdf('one'), two = pdf('two'), rect: ShareRect = [0.1, 0.1, 0.4, 0.2], moved: ShareRect = [0.2, 0.5, 0.5, 0.6];
  await client.upload(...at, 1, one.bytes, one.sha256, 2);
  await client.upload(...at, 2, two.bytes, two.sha256, 1);
  const ada = await reviewer('Ada');
  const old = (await ada.comment({ page: 1, rect, body: 'On version 1', version: 1 })).body.commentId as string;
  const now = (await ada.comment({ page: 0, rect, body: 'On version 2' })).body.commentId as string;
  const place = (commentId: string) => ({ commentId, page: 0, rect: moved, rects: [moved] });
  // Any comment of the share takes a place, sent or not: the answer says nothing about the reviewer's work.
  assert.equal(await client.placements(...at, 2, [place(old)]), undefined);
  assert.equal(server.requests.at(-1)!.path, `/api/author/shares/${shareId}/versions/2/placements`);
  assert.deepEqual(server.placements(shareId), [{ commentId: old, version: 2, page: 0, rect: moved, rects: [moved] }]);
  // A place given again replaces the one stored, and the reviewer's own list carries it.
  await client.placements(...at, 2, [{ ...place(old), rect, rects: [] }]);
  assert.deepEqual(server.placements(shareId), [{ commentId: old, version: 2, page: 0, rect, rects: [] }]);
  assert.deepEqual((await ada.comments()).map(comment => comment.placements), [[{ version: 2, page: 0, rect, rects: [] }], []]);
  // A comment made on version 2 sits in version 1 as well.
  await client.placements(...at, 1, [{ ...place(now), page: 1 }]);
  assert.equal(server.placements(shareId).length, 2);

  // Refused, and one refused placement takes its whole request with it.
  const other = await client.create(server.origin, 'papilot-share-dev', { title: 'Other' });
  await client.upload(server.origin, other.shareId, other.authorKey, 1, one.bytes, one.sha256, 2);
  const elsewhere = (await (await new FakeReviewer(server, FakeShareServer.token(other.linkUrl)).join('Eve')).comment({ page: 0, rect, body: 'Another share' })).body.commentId as string;
  const before = JSON.stringify(server.placements(shareId));
  const refused = async (version: number, placements: Parameters<ShareClient['placements']>[4], error: { statusCode: number; code: string }, why: string) => {
    await assert.rejects(client.placements(...at, version, placements), error, why);
    assert.equal(JSON.stringify(server.placements(shareId)), before, why);
  };
  const invalid = { statusCode: 400, code: 'invalid_request' }, tooLarge = { statusCode: 413, code: 'too_large' };
  await refused(2, [place(old), place(now)], invalid, 'a comment made on that version itself');
  await refused(2, [place(old), place(elsewhere)], invalid, 'a comment of another share');
  await refused(2, [place(old), place('cmt_unknown')], invalid, 'a comment that does not exist');
  await refused(2, [place(old), place(old)], invalid, 'a comment named twice');
  await refused(2, [{ ...place(old), page: 1 }], invalid, 'a page that version does not have');
  await refused(2, [{ ...place(old), rect: [0.5, 0.5, 0.1, 2] }], invalid, 'a rect that is none');
  await refused(3, [place(old)], invalid, 'a version that does not exist');
  await refused(2, [{ ...place(old), rects: Array(SHARE_LIMITS.rectsPerComment + 1).fill(moved) }], tooLarge, 'more rects than a mark has');
  // A hundred at once are taken, with every rect a mark can have; one more is not.
  const many: string[] = [];
  for (let n = 0; n < SHARE_LIMITS.placementsPerRequest + 1; n++) many.push((await ada.comment({ page: 0, rect, body: `Comment ${n}`, version: 1 })).body.commentId);
  await refused(2, many.map(place), tooLarge, 'more placements than a request takes');
  await client.placements(...at, 2, many.slice(0, SHARE_LIMITS.placementsPerRequest).map(commentId => ({ ...place(commentId), rects: Array(SHARE_LIMITS.rectsPerComment).fill(moved) })));
  assert.equal(server.requests.at(-1)!.placements, SHARE_LIMITS.placementsPerRequest);
  assert.equal(server.placements(shareId).length, 2 + SHARE_LIMITS.placementsPerRequest);

  // An ended share takes no placement.
  await client.revoke(...at);
  await assert.rejects(client.placements(...at, 2, [place(old)]), { statusCode: 410, code: 'revoked' });
  server.shares.get(shareId)!.status = 'active';
  server.shares.get(shareId)!.expiresAt = new Date(Date.now() - 1000).toISOString();
  await assert.rejects(client.placements(...at, 2, [place(old)]), { statusCode: 410, code: 'expired' });
});
