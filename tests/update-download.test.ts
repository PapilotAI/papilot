import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { downloadVerifiedFile, isUpdateCanceled } from '../bin/update-download.mjs';
import { download } from '../src/server/update-install.ts';

const url = 'https://github.com/PapilotAI/papilot/releases/download/v1.1.0/desktop.json';
const failed = /The new version could not be installed/;

function streamedResponse(init: ResponseInit = {}) {
  let chunks = 0, cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (chunks === 64) controller.close();
      else { chunks++; controller.enqueue(new Uint8Array(1024)); }
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  return { response: new Response(body, init), chunks: () => chunks, cancelled: () => cancelled };
}

for (const headers of [undefined, { 'Content-Length': '64' }]) {
  test(`update download stops an oversized stream with ${headers ? 'a small' : 'no'} Content-Length`, async () => {
    const source = streamedResponse({ headers });
    await assert.rejects(download(url, async () => source.response, 4096), failed);
    assert.equal(source.chunks(), 5, 'Stop on the first chunk over the limit, without reading the remainder');
    assert.equal(source.cancelled(), true);
    assert.equal(source.response.body!.locked, false);
  });
}

test('update download accepts exact-limit binary data and empty responses', async () => {
  const chunks = [new Uint8Array([0, 255]), new Uint8Array([128, 1, 2])];
  const response = new Response(new ReadableStream({
    start(controller) { for (const chunk of chunks) controller.enqueue(chunk); controller.close(); },
  }));
  assert.deepEqual(await download(url, async () => response, 5), Buffer.from([0, 255, 128, 1, 2]));
  assert.equal(response.body!.locked, false);
  assert.deepEqual(await download(url, async () => new Response(null, { status: 204 }), 0), Buffer.alloc(0));
});

test('update download applies the limit to decoded HTTP data', async t => {
  const compressed = gzipSync(Buffer.alloc(65536));
  assert.ok(compressed.length < 1024);
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Length': compressed.length });
    response.end(compressed);
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  let decoded: Response | undefined, cancelled = false;
  const fetcher: typeof fetch = async (_input, init) => {
    decoded = await fetch(`http://127.0.0.1:${address.port}`, init);
    const body = decoded.body!, cancel = body.cancel.bind(body);
    t.mock.method(body, 'cancel', async () => { cancelled = true; await cancel(); });
    return decoded;
  };
  await assert.rejects(download(url, fetcher, 1024), failed);
  assert.equal(cancelled, true, 'Cancel the decoded body rather than waiting for its end');
  assert.equal(decoded!.body!.locked, false);
});

test('update download preserves a stream failure and releases its reader', async () => {
  const failure = new Error('download connection lost');
  const response = new Response(new ReadableStream({
    pull(controller) { controller.error(failure); },
  }));
  await assert.rejects(download(url, async () => response, 1024), error => error === failure);
  assert.equal(response.body!.locked, false);
});

for (const init of [{ status: 503 }, { headers: { 'Content-Length': '65536' } }]) {
  test(`update download cancels a rejected ${init.status ? 'HTTP status' : 'declared size'} body`, async () => {
    const source = streamedResponse(init);
    await assert.rejects(download(url, async () => source.response, 1024), failed);
    assert.equal(source.chunks(), 0);
    assert.equal(source.cancelled(), true);
  });
}

test('update download cancels missing manifests and redirect bodies', async () => {
  const missing = streamedResponse({ status: 404 });
  assert.equal(await download(url, async () => missing.response, 1024, true), null);
  assert.equal(missing.cancelled(), true);
  assert.equal(missing.chunks(), 0);
  const redirect = streamedResponse({ status: 302, headers: { Location: 'https://release-assets.githubusercontent.com/desktop.json' } });
  const requests: string[] = [];
  const fetcher: typeof fetch = async input => {
    requests.push(String(input));
    return requests.length === 1 ? redirect.response : new Response('ok');
  };
  assert.deepEqual(await download(url, fetcher, 2), Buffer.from('ok'));
  assert.equal(redirect.cancelled(), true);
  assert.equal(redirect.chunks(), 0);
  assert.deepEqual(requests, [url, 'https://release-assets.githubusercontent.com/desktop.json']);
});

test('downloadVerifiedFile streams with progress, cancels cleanly and resumes via HTTP Range', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-resume-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const payload = Buffer.concat([Buffer.alloc(4096, 0x41), Buffer.alloc(4096, 0x42), Buffer.alloc(2048, 0x43)]);
  const sha256 = createHash('sha256').update(payload).digest('hex');
  const assetUrl = 'https://github.com/PapilotAI/papilot/releases/download/v1.2.0/Papilot-1.2.0-win-x64.exe';
  const destination = path.join(folder, 'Papilot-1.2.0-win-x64.exe');
  const controller = new AbortController();
  const seenRanges: (string | null)[] = [];
  const progress: [number, number][] = [];

  const firstFetch: typeof fetch = async (_input, init) => {
    seenRanges.push(new Headers(init?.headers).get('range'));
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(stream) {
        if (sent === 0) {
          sent = 4096;
          stream.enqueue(payload.subarray(0, 4096));
        } else {
          controller.abort();
        }
      },
    });
    return new Response(body, { status: 200, headers: { 'Content-Length': String(payload.length) } });
  };
  await assert.rejects(
    downloadVerifiedFile(assetUrl, destination, {
      size: payload.length,
      sha256,
      fetcher: firstFetch,
      signal: controller.signal,
      onProgress: (downloaded, total) => progress.push([downloaded, total]),
    }),
    error => isUpdateCanceled(error),
  );
  assert.equal(fs.existsSync(destination), false);
  assert.equal(fs.statSync(`${destination}.part`).size, 4096, 'Cancel retains partial bytes for resume');

  const resumeFetch: typeof fetch = async (_input, init) => {
    const range = new Headers(init?.headers).get('range');
    seenRanges.push(range);
    assert.equal(range, 'bytes=4096-');
    const rest = payload.subarray(4096);
    return new Response(rest, {
      status: 206,
      headers: {
        'Content-Length': String(rest.length),
        'Content-Range': `bytes 4096-${payload.length - 1}/${payload.length}`,
      },
    });
  };
  await downloadVerifiedFile(assetUrl, destination, {
    size: payload.length,
    sha256,
    fetcher: resumeFetch,
    onProgress: (downloaded, total) => progress.push([downloaded, total]),
  });
  assert.deepEqual(seenRanges, [null, 'bytes=4096-']);
  assert.deepEqual(fs.readFileSync(destination), payload);
  assert.equal(fs.existsSync(`${destination}.part`), false);
  assert.equal(fs.existsSync(`${destination}.part.json`), false);
  assert.deepEqual(progress.at(-1), [payload.length, payload.length]);

  // A second call reuses the already verified file without hitting the network.
  let networkCalls = 0;
  await downloadVerifiedFile(assetUrl, destination, {
    size: payload.length,
    sha256,
    fetcher: async () => { networkCalls++; return new Response(null, { status: 500 }); },
  });
  assert.equal(networkCalls, 0);
});

test('downloadVerifiedFile falls back when Range is ignored or rejected and removes corrupt files', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-resume-fallback-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const payload = Buffer.from('full-installer-bytes-for-fallback');
  const sha256 = createHash('sha256').update(payload).digest('hex');
  const assetUrl = 'https://github.com/PapilotAI/papilot/releases/download/v1.2.0/Papilot-1.2.0-mac-arm64.dmg';
  const destination = path.join(folder, 'Papilot-1.2.0-mac-arm64.dmg');

  fs.writeFileSync(`${destination}.part`, payload.subarray(0, 8));
  fs.writeFileSync(`${destination}.part.json`, JSON.stringify({ url: assetUrl, size: payload.length, sha256 }));
  let attempts = 0;
  const fetcher: typeof fetch = async (_input, init) => {
    attempts++;
    if (attempts === 1) {
      assert.equal(new Headers(init?.headers).get('range'), 'bytes=8-');
      return new Response(null, { status: 416 });
    }
    assert.equal(new Headers(init?.headers).get('range'), null);
    return new Response(payload, { status: 200, headers: { 'Content-Length': String(payload.length) } });
  };
  await downloadVerifiedFile(assetUrl, destination, { size: payload.length, sha256, fetcher });
  assert.equal(attempts, 2);
  assert.deepEqual(fs.readFileSync(destination), payload);

  const corruptDest = path.join(folder, 'corrupt.dmg');
  await assert.rejects(
    downloadVerifiedFile(assetUrl, corruptDest, {
      size: payload.length,
      sha256: '0'.repeat(64),
      fetcher: async () => new Response(payload, { status: 200, headers: { 'Content-Length': String(payload.length) } }),
    }),
  );
  assert.equal(fs.existsSync(corruptDest), false);
  assert.equal(fs.existsSync(`${corruptDest}.part`), false);
});
