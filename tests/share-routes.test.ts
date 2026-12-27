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
import { FakeShareServer } from './fixtures/share-server.ts';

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
  const tunneledCreate = await server.inject({ method: 'POST', url: '/api/projects/paper/shares', headers: { host: tunnelHost, authorization: 'DPoP x' }, payload: {} });
  assert.equal(tunneledCreate.statusCode, 403, tunneledCreate.body);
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
    // The PDF travels with its hash and page count; the same PDF again is answered as stored, another is refused.
    const pdf = Buffer.from('%PDF-1.7 test'), sha256 = createHash('sha256').update(pdf).digest('hex');
    await assert.rejects(client.upload(server.origin, created.shareId, created.authorKey, pdf, 'f'.repeat(64), 1), { statusCode: 400, code: 'hash_mismatch' });
    assert.deepEqual(await client.upload(server.origin, created.shareId, created.authorKey, pdf, sha256, 1), { byteSize: pdf.byteLength, sha256, pageCount: 1 });
    assert.deepEqual(await client.upload(server.origin, created.shareId, created.authorKey, pdf, sha256, 1), { byteSize: pdf.byteLength, sha256, pageCount: 1 });
    const other = Buffer.from('%PDF-1.7 other');
    await assert.rejects(client.upload(server.origin, created.shareId, created.authorKey, other, createHash('sha256').update(other).digest('hex'), 1), { statusCode: 409, code: 'upload_conflict' });
    await client.revoke(server.origin, created.shareId, created.authorKey);
    await assert.rejects(client.upload(server.origin, created.shareId, created.authorKey, pdf, sha256, 1), { statusCode: 410, code: 'revoked' });
    const error = await client.upload(server.origin, created.shareId, created.authorKey, pdf, sha256, 1).then(() => new Error(), (e: Error) => e);
    assert.ok(!error.message.includes(created.authorKey) && !error.message.includes(server.origin));
  } finally { await server.close(); }
});
