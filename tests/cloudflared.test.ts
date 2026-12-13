import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CLOUDFLARED_RELEASE_ASSETS,
  CLOUDFLARED_VERSION,
  cloudflaredAssetFor,
  cloudflaredBinaryName,
  downloadCloudflaredAsset,
  resolveHttpsProxyForUrl,
} from '../bin/cloudflared-assets.mjs';
import { CloudflaredSupervisor, installCloudflaredBinary, resolveCloudflaredBinary } from '../src/server/connect/cloudflared.ts';

function normalizeTestPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function makeFakeCloudflared(dir: string, options: { version?: string; rawOutput?: string; exitCode?: number; executable?: boolean } = {}): string {
  fs.mkdirSync(dir, { recursive: true });
  const exitCode = options.exitCode ?? 0;
  const output = options.rawOutput ?? `cloudflared version ${options.version ?? CLOUDFLARED_VERSION}`;
  if (process.platform === 'win32') {
    const file = path.join(dir, 'cloudflared.cmd');
    fs.writeFileSync(file, `@echo off\r\necho ${output}\r\nexit /b ${exitCode}\r\n`);
    return file;
  }
  const file = path.join(dir, 'cloudflared');
  fs.writeFileSync(file, `#!/bin/sh\necho "${output}"\nexit ${exitCode}\n`, { mode: options.executable === false ? 0o644 : 0o755 });
  fs.chmodSync(file, options.executable === false ? 0o644 : 0o755);
  return file;
}

function writeManagedCandidate(dataDir: string, options: { version?: string; exitCode?: number; executable?: boolean; asDir?: boolean } = {}): string {
  const managedDir = path.join(dataDir, 'connect', 'bin');
  fs.mkdirSync(managedDir, { recursive: true });
  const managedPath = path.join(managedDir, cloudflaredBinaryName());
  if (options.asDir) {
    fs.mkdirSync(managedPath, { recursive: true });
    return managedPath;
  }
  if (process.platform === 'win32') {
    if (options.executable === false) {
      // Non-PE placeholder fails execution on Windows.
      fs.writeFileSync(managedPath, 'not-a-valid-pe-binary');
    } else {
      // Copy node.exe as a genuine runnable PE binary (exits 0 on --version with non-cloudflared text).
      fs.copyFileSync(process.execPath, managedPath);
    }
    return managedPath;
  }
  const exitCode = options.exitCode ?? 0;
  const version = options.version ?? '2026.11.0';
  fs.writeFileSync(managedPath, `#!/bin/sh\necho "cloudflared version ${version}"\nexit ${exitCode}\n`, { mode: options.executable === false ? 0o644 : 0o755 });
  fs.chmodSync(managedPath, options.executable === false ? 0o644 : 0o755);
  return managedPath;
}

test('resolveCloudflaredBinary prioritizes override > managed > bundled > PATH and skips unusable implicit candidates', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-cf-resolve-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const dataDir = path.join(tmp, 'data');
  const bundledDir = path.join(tmp, 'bundled');
  const overrideDir = path.join(tmp, 'override');
  const brokenPathDir = path.join(tmp, 'broken-on-path');
  const fallbackPathDir = path.join(tmp, 'fallback-on-path');
  const bundledBin = makeFakeCloudflared(bundledDir, { version: CLOUDFLARED_VERSION });
  const overrideBin = makeFakeCloudflared(overrideDir, { version: '2026.9.1' });
  const brokenPathBin = makeFakeCloudflared(brokenPathDir, { exitCode: 1 });
  const fallbackPathBin = makeFakeCloudflared(fallbackPathDir, { version: '2026.8.2' });

  // 1. Bundled binary is discovered when usable and no override/managed exists.
  const fromBundled = resolveCloudflaredBinary(dataDir, {
    PATH: fallbackPathDir,
    PAPILOT_BUNDLED_CLOUDFLARED_PATH: bundledBin,
  });
  assert.equal(fromBundled.available, true);
  if (fromBundled.available) {
    assert.equal(fromBundled.source, 'bundled');
    assert.equal(normalizeTestPath(fromBundled.executablePath), normalizeTestPath(bundledBin));
    assert.equal(fromBundled.version, CLOUDFLARED_VERSION);
  }

  // 2. Unusable bundled paths (missing, directory, non-executable, failing exit code) fall through
  //    to a controlled working PATH fallback — even when the failing bundled directory is prepended to PATH.
  const nonExecBundled = makeFakeCloudflared(path.join(tmp, 'nonexec-bundled'), { executable: false });
  const unusableCandidates = [
    path.join(tmp, 'does-not-exist'),
    bundledDir, // directory
    brokenPathBin, // failing binary ALSO sitting ahead of fallback on PATH
    ...(process.platform !== 'win32' ? [nonExecBundled] : []),
  ];
  for (const candidate of unusableCandidates) {
    const res = resolveCloudflaredBinary(dataDir, {
      PATH: [brokenPathDir, fallbackPathDir].join(path.delimiter),
      PAPILOT_BUNDLED_CLOUDFLARED_PATH: candidate,
    });
    assert.equal(res.available, true, `Fallback PATH binary should be selected when bundled candidate is unusable: ${candidate}`);
    if (res.available) {
      assert.equal(res.source, 'path');
      assert.equal(normalizeTestPath(res.executablePath), normalizeTestPath(fallbackPathBin));
      assert.equal(res.version, '2026.8.2');
    }
  }

  // 3. Runnable binary with unrecognized version string still resolves with version: null.
  const customOutputBin = makeFakeCloudflared(path.join(tmp, 'custom-ver'), { rawOutput: 'custom-dev-build' });
  const customRes = resolveCloudflaredBinary(dataDir, {
    PATH: fallbackPathDir,
    PAPILOT_BUNDLED_CLOUDFLARED_PATH: customOutputBin,
  });
  assert.equal(customRes.available, true);
  if (customRes.available) {
    assert.equal(customRes.source, 'bundled');
    assert.equal(customRes.version, null);
  }

  // 4. Supplied env.PATH is honored without mutating process.env.PATH (including skipping earlier broken PATH entries).
  const fromEnvPath = resolveCloudflaredBinary(dataDir, { PATH: [brokenPathDir, fallbackPathDir].join(path.delimiter) });
  assert.equal(fromEnvPath.available, true);
  if (fromEnvPath.available) {
    assert.equal(fromEnvPath.source, 'path');
    assert.equal(normalizeTestPath(fromEnvPath.executablePath), normalizeTestPath(fallbackPathBin));
    assert.equal(fromEnvPath.version, '2026.8.2');
  }

  // 5. Unusable managed binary does NOT shadow a working bundled binary.
  writeManagedCandidate(dataDir, { executable: false });
  const fallbackToBundled = resolveCloudflaredBinary(dataDir, {
    PATH: fallbackPathDir,
    PAPILOT_BUNDLED_CLOUDFLARED_PATH: bundledBin,
  });
  assert.equal(fallbackToBundled.available, true);
  if (fallbackToBundled.available) {
    assert.equal(fallbackToBundled.source, 'bundled');
    assert.equal(normalizeTestPath(fallbackToBundled.executablePath), normalizeTestPath(bundledBin));
  }

  // 6. Usable managed binary beats bundled binary.
  const managedPath = writeManagedCandidate(dataDir, { version: '2026.11.0', executable: true });
  const fromManaged = resolveCloudflaredBinary(dataDir, {
    PATH: fallbackPathDir,
    PAPILOT_BUNDLED_CLOUDFLARED_PATH: bundledBin,
  });
  assert.equal(fromManaged.available, true);
  if (fromManaged.available) {
    assert.equal(fromManaged.source, 'managed');
    assert.equal(normalizeTestPath(fromManaged.executablePath), normalizeTestPath(managedPath));
  }

  // 7. Explicit override preserves precedence: unusable override reports actionable error and marks
  //    supported: false so Connect does not trigger pointless repeated managed downloads.
  const badOverride = resolveCloudflaredBinary(dataDir, {
    PATH: fallbackPathDir,
    PAPILOT_CLOUDFLARED_PATH: bundledDir,
    PAPILOT_BUNDLED_CLOUDFLARED_PATH: bundledBin,
  });
  assert.equal(badOverride.available, false);
  if (!badOverride.available) {
    assert.equal(badOverride.supported, false, 'Invalid explicit override must not trigger automatic installation');
    assert.match(badOverride.reason, /PAPILOT_CLOUDFLARED_PATH is not usable/i);
  }

  // 8. Valid explicit override beats both managed and bundled binaries.
  const fromOverride = resolveCloudflaredBinary(dataDir, {
    PATH: fallbackPathDir,
    PAPILOT_CLOUDFLARED_PATH: overrideBin,
    PAPILOT_BUNDLED_CLOUDFLARED_PATH: bundledBin,
  });
  assert.equal(fromOverride.available, true);
  if (fromOverride.available) {
    assert.equal(fromOverride.source, 'override');
    assert.equal(normalizeTestPath(fromOverride.executablePath), normalizeTestPath(overrideBin));
    assert.equal(fromOverride.version, '2026.9.1');
  }
});

test('resolveHttpsProxyForUrl handles HTTPS_PROXY, ALL_PROXY, IPv6, bracketed ports, and wildcard NO_PROXY rules', () => {
  const ghUrl = 'https://github.com/cloudflare/cloudflared/releases/download/2026.10.4/cloudflared-linux-amd64';
  const proxy = 'http://127.0.0.1:6152';
  assert.equal(resolveHttpsProxyForUrl(ghUrl, {}), '');
  assert.equal(resolveHttpsProxyForUrl(ghUrl, { HTTPS_PROXY: proxy }), proxy);
  assert.equal(resolveHttpsProxyForUrl(ghUrl, { https_proxy: proxy }), proxy);
  assert.equal(resolveHttpsProxyForUrl(ghUrl, { ALL_PROXY: 'https://proxy.example.com:8443' }), 'https://proxy.example.com:8443');
  assert.equal(resolveHttpsProxyForUrl(ghUrl, { HTTPS_PROXY: 'socks5://127.0.0.1:1080' }), '');
  assert.equal(resolveHttpsProxyForUrl(ghUrl, { HTTPS_PROXY: proxy, NO_PROXY: 'github.com' }), '');
  assert.equal(resolveHttpsProxyForUrl(ghUrl, { HTTPS_PROXY: proxy, NO_PROXY: '.github.com' }), '');
  assert.equal(resolveHttpsProxyForUrl(ghUrl, { HTTPS_PROXY: proxy, NO_PROXY: 'github.com:8443' }), proxy);
  assert.equal(resolveHttpsProxyForUrl(ghUrl, { HTTPS_PROXY: proxy, NO_PROXY: 'github.com:443' }), '');
  assert.equal(resolveHttpsProxyForUrl(ghUrl, { HTTPS_PROXY: proxy, NO_PROXY: '*' }), '');
  assert.equal(resolveHttpsProxyForUrl('http://127.0.0.1:7274/health', { HTTPS_PROXY: proxy }), '');

  // IPv6 literals and bracketed host:port entries.
  assert.equal(resolveHttpsProxyForUrl('https://[::1]/', { HTTPS_PROXY: proxy, NO_PROXY: '::1' }), '');
  assert.equal(resolveHttpsProxyForUrl('https://[0:0:0:0:0:0:0:1]/', { HTTPS_PROXY: proxy, NO_PROXY: '::1' }), '');
  assert.equal(resolveHttpsProxyForUrl('https://[::1]:8443/', { HTTPS_PROXY: proxy, NO_PROXY: '[::1]:8443' }), '');
  assert.equal(resolveHttpsProxyForUrl('https://[::1]:8443/', { HTTPS_PROXY: proxy, NO_PROXY: '[::1]:9999' }), proxy);
  assert.equal(resolveHttpsProxyForUrl('https://[::1]:8443/', { HTTPS_PROXY: proxy, NO_PROXY: '::1' }), '');

  // Wildcard subdomain entries (*.domain).
  assert.equal(resolveHttpsProxyForUrl('https://release-assets.githubusercontent.com/file', { HTTPS_PROXY: proxy, NO_PROXY: '*.githubusercontent.com' }), '');
  assert.equal(resolveHttpsProxyForUrl('https://githubusercontent.com/file', { HTTPS_PROXY: proxy, NO_PROXY: '*.githubusercontent.com' }), proxy);
});

test('downloadCloudflaredAsset and installCloudflaredBinary handle malformed redirects, limits, proxy timeouts, per-hop direct/proxy selection, and checksums', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-cf-dl-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cacheDir = path.join(tmp, 'cache');
  const dataDir = path.join(tmp, 'data');

  const asset = cloudflaredAssetFor('linux', 'x64');
  assert.ok(asset);
  assert.equal(CLOUDFLARED_RELEASE_ASSETS['linux-x64']?.sha256, asset.sha256);

  // 1. Corrupt cache file is ignored, and tampered download bytes are rejected with localized error.
  fs.mkdirSync(cacheDir, { recursive: true });
  const cacheFile = path.join(cacheDir, `cloudflared-${CLOUDFLARED_VERSION}-linux-x64-${asset.sha256.slice(0, 12)}.bin`);
  fs.writeFileSync(cacheFile, Buffer.from('corrupt-cache-bytes'));
  let fetchCalls = 0;
  await assert.rejects(
    downloadCloudflaredAsset({
      platform: 'linux',
      arch: 'x64',
      cacheDir,
      env: {},
      fetcher: async () => {
        fetchCalls += 1;
        return new Response(Buffer.from('tampered-download-bytes'), { status: 200 });
      },
    }),
    /checksum did not match/i,
  );
  assert.equal(fetchCalls, 1, 'Corrupt cache entry must not bypass SHA-256 verification');

  // 2. Malformed Location redirect on custom fetch rejects cleanly with localized message.
  await assert.rejects(
    installCloudflaredBinary(
      dataDir,
      async () => new Response(null, { status: 302, headers: { location: 'http://[::1' } }),
      {},
    ),
    /Could not download cloudflared: invalid download redirect\./,
  );

  // 3. Malformed Location redirect inside node:https callback rejects cleanly (never throws uncaught).
  {
    const httpsGetSpy = t.mock.method(https, 'get', ((_url: unknown, _opts: unknown, cb?: (res: EventEmitter) => void) => {
      const req = Object.assign(new EventEmitter(), { destroy() {} });
      queueMicrotask(() => {
        const res = Object.assign(new EventEmitter(), {
          statusCode: 302,
          headers: { location: 'http://[::1' },
          resume() {},
          destroy() {},
        });
        cb?.(res);
      });
      return req;
    }) as unknown as typeof https.get);
    try {
      await assert.rejects(
        downloadCloudflaredAsset({
          platform: 'linux',
          arch: 'x64',
          env: { HTTPS_PROXY: 'http://127.0.0.1:6152' },
        }),
        err => (err as { code?: string })?.code === 'CLOUDFLARED_INVALID_REDIRECT',
      );
    } finally {
      httpsGetSpy.mock.restore();
    }
  }

  // 4. Non-HTTPS redirect and excessive redirects are rejected on custom fetch too.
  await assert.rejects(
    installCloudflaredBinary(
      dataDir,
      async () => new Response(null, { status: 302, headers: { location: 'http://insecure.example/cloudflared' } }),
      {},
    ),
    /Could not download cloudflared: invalid download redirect\./,
  );
  await assert.rejects(
    installCloudflaredBinary(
      dataDir,
      async () => new Response(null, { status: 302, headers: { location: 'https://github.com/loop' } }),
      {},
    ),
    /Could not download cloudflared: invalid download redirect\./,
  );

  // 5. Streaming byte cap rejects oversized responses on custom fetch.
  await assert.rejects(
    installCloudflaredBinary(
      dataDir,
      async () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(12));
          controller.enqueue(new Uint8Array(12));
          controller.close();
        },
      }), { status: 200 }),
      {},
      { maxBytes: 16 },
    ),
    /Downloaded cloudflared binary exceeded the maximum allowed size\./,
  );

  // 6. Stalled proxy CONNECT handshake aborts promptly at the absolute deadline.
  {
    const sockets = new Set<net.Socket>();
    const blackholeProxy = net.createServer(socket => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.resume();
    });
    await new Promise<void>(resolve => blackholeProxy.listen(0, '127.0.0.1', () => resolve()));
    const addr = blackholeProxy.address() as net.AddressInfo;
    const started = Date.now();
    try {
      await assert.rejects(
        installCloudflaredBinary(
          dataDir,
          fetch,
          { HTTPS_PROXY: `http://127.0.0.1:${addr.port}` },
          { timeoutMs: 80 },
        ),
        /Downloading cloudflared timed out\. Check your connection or proxy settings and try again\./,
      );
      assert.ok(Date.now() - started < 2000, 'Stalled proxy CONNECT must abort promptly at deadline');
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>(resolve => blackholeProxy.close(() => resolve()));
    }
  }

  // 7. Single proxy authority: with NODE_USE_ENV_PROXY=1 and NO_PROXY=github.com, hop 1 uses
  //    direct node:https (agent === undefined, never native fetch) and hop 2 routes through HTTPS_PROXY.
  {
    let seenConnectTarget = '';
    let hop1Agent: unknown = 'unset';
    const proxyServer = net.createServer(socket => {
      socket.once('data', buf => {
        const firstLine = buf.toString('utf8').split('\r\n')[0] || '';
        seenConnectTarget = firstLine;
        socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
      });
    });
    await new Promise<void>(resolve => proxyServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = proxyServer.address() as net.AddressInfo;
    const origHttpsGet = https.get;
    const httpsGetSpy = t.mock.method(https, 'get', ((url: unknown, opts: { agent?: unknown }, cb?: (res: EventEmitter) => void) => {
      const href = url instanceof URL ? url.href : String(url);
      if (href.startsWith('https://github.com/')) {
        hop1Agent = opts?.agent;
        const req = Object.assign(new EventEmitter(), { destroy() {} });
        queueMicrotask(() => {
          const res = Object.assign(new EventEmitter(), {
            statusCode: 302,
            headers: { location: 'https://release-assets.githubusercontent.com/cloudflared-linux-amd64' },
            resume() {},
            destroy() {},
          });
          cb?.(res);
        });
        return req;
      }
      return origHttpsGet(url as URL, opts as https.RequestOptions, cb as ((res: import('node:http').IncomingMessage) => void));
    }) as unknown as typeof https.get);
    try {
      await assert.rejects(
        downloadCloudflaredAsset({
          platform: 'linux',
          arch: 'x64',
          env: {
            NODE_USE_ENV_PROXY: '1',
            HTTPS_PROXY: `http://127.0.0.1:${addr.port}`,
            NO_PROXY: 'github.com',
          },
          timeoutMs: 2000,
        }),
      );
      assert.equal(hop1Agent, undefined, 'Direct hop must use direct node:https without a proxy agent');
      assert.match(seenConnectTarget, /^CONNECT release-assets\.githubusercontent\.com:443 HTTP\/1\./);
    } finally {
      httpsGetSpy.mock.restore();
      await new Promise<void>(resolve => proxyServer.close(() => resolve()));
    }
  }
});

test('CloudflaredSupervisor.close terminates wrapper descendant processes cleanly', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-cf-tree-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const dataDir = path.join(tmp, 'data');
  const pidFile = path.join(tmp, 'child.pid');
  const workerScript = path.join(tmp, 'worker.mjs');
  fs.writeFileSync(
    workerScript,
    `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nconsole.log('Registered tunnel connection protocol=http2');\nsetInterval(() => {}, 60_000);\n`,
  );

  let wrapperPath: string;
  if (process.platform === 'win32') {
    wrapperPath = path.join(tmp, 'cloudflared.cmd');
    fs.writeFileSync(
      wrapperPath,
      `@echo off\r\nif "%1"=="--version" (\r\n  echo cloudflared version ${CLOUDFLARED_VERSION}\r\n  exit /b 0\r\n)\r\n"${process.execPath}" "${workerScript}"\r\n`,
    );
  } else {
    wrapperPath = path.join(tmp, 'cloudflared');
    fs.writeFileSync(
      wrapperPath,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  echo "cloudflared version ${CLOUDFLARED_VERSION}"\n  exit 0\nfi\n"${process.execPath}" "${workerScript}" &\nwait\n`,
      { mode: 0o755 },
    );
  }

  const supervisor = new CloudflaredSupervisor(dataDir, {
    env: { ...process.env, PAPILOT_CLOUDFLARED_PATH: wrapperPath },
  });
  let descendantPid = 0;
  try {
    await supervisor.applyConfig({
      providerKind: 'cloudflare_tunnel',
      connectorToken: 'test-token',
      tunnelId: 'tun_tree',
      tunnelName: 'tree-test',
    });
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (fs.existsSync(pidFile)) {
        const parsed = Number(fs.readFileSync(pidFile, 'utf8').trim());
        if (Number.isInteger(parsed) && parsed > 0) {
          descendantPid = parsed;
          break;
        }
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(descendantPid > 0, 'Wrapper must start descendant node process');
    await supervisor.close();

    // Wait briefly for OS process table cleanup and verify the descendant is no longer alive.
    let alive = true;
    const stopDeadline = Date.now() + 5000;
    while (Date.now() < stopDeadline) {
      try {
        process.kill(descendantPid, 0);
        await new Promise(resolve => setTimeout(resolve, 50));
      } catch {
        alive = false;
        break;
      }
    }
    assert.equal(alive, false, `Descendant process ${descendantPid} must be terminated on close()`);
  } finally {
    await supervisor.close();
    if (descendantPid > 0) {
      try { process.kill(descendantPid, 'SIGKILL'); } catch { /* already dead */ }
    }
  }
});
