import assert from 'node:assert/strict';
import fs from 'node:fs';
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
import { resolveCloudflaredBinary } from '../src/server/connect/cloudflared.ts';

function makeFakeCloudflared(dir: string, version: string): string {
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform === 'win32') {
    const file = path.join(dir, 'cloudflared.cmd');
    fs.writeFileSync(file, `@echo off\r\necho cloudflared version ${version}\r\n`);
    return file;
  }
  const file = path.join(dir, 'cloudflared');
  fs.writeFileSync(file, `#!/bin/sh\necho "cloudflared version ${version}"\n`, { mode: 0o755 });
  return file;
}

test('resolveCloudflaredBinary prioritizes override > managed > bundled > PATH', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-cf-resolve-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const dataDir = path.join(tmp, 'data');
  const bundledDir = path.join(tmp, 'bundled');
  const overrideDir = path.join(tmp, 'override');
  const bundledBin = makeFakeCloudflared(bundledDir, CLOUDFLARED_VERSION);
  const overrideBin = makeFakeCloudflared(overrideDir, '2026.9.1');

  // 1. Bundled binary is discovered when present and no override/managed exists.
  const fromBundled = resolveCloudflaredBinary(dataDir, {
    PAPILOT_BUNDLED_CLOUDFLARED_PATH: bundledBin,
  });
  assert.equal(fromBundled.available, true);
  if (fromBundled.available) {
    assert.equal(fromBundled.source, 'bundled');
    assert.equal(fromBundled.executablePath, bundledBin);
    if (process.platform !== 'win32') {
      assert.equal(fromBundled.version, CLOUDFLARED_VERSION);
    }
  }

  // 2. Missing bundled path falls through cleanly without returning an override error.
  const missingBundled = resolveCloudflaredBinary(dataDir, {
    PAPILOT_BUNDLED_CLOUDFLARED_PATH: path.join(tmp, 'does-not-exist'),
  });
  assert.notEqual(missingBundled.available ? missingBundled.source : null, 'bundled');

  // 3. Managed binary in dataDir/connect/bin beats bundled binary.
  const managedDir = path.join(dataDir, 'connect', 'bin');
  fs.mkdirSync(managedDir, { recursive: true });
  const managedPath = path.join(managedDir, cloudflaredBinaryName());
  if (process.platform === 'win32') {
    fs.writeFileSync(managedPath, 'placeholder');
  } else {
    fs.writeFileSync(managedPath, '#!/bin/sh\necho "cloudflared version 2026.11.0"\n', { mode: 0o755 });
  }
  const fromManaged = resolveCloudflaredBinary(dataDir, {
    PAPILOT_BUNDLED_CLOUDFLARED_PATH: bundledBin,
  });
  assert.equal(fromManaged.available, true);
  if (fromManaged.available) {
    assert.equal(fromManaged.source, 'managed');
    assert.equal(fromManaged.executablePath, managedPath);
  }

  // 4. Explicit override beats both managed and bundled binaries.
  const fromOverride = resolveCloudflaredBinary(dataDir, {
    PAPILOT_CLOUDFLARED_PATH: overrideBin,
    PAPILOT_BUNDLED_CLOUDFLARED_PATH: bundledBin,
  });
  assert.equal(fromOverride.available, true);
  if (fromOverride.available) {
    assert.equal(fromOverride.source, 'override');
    assert.equal(fromOverride.executablePath, overrideBin);
  }
});

test('resolveHttpsProxyForUrl respects HTTPS_PROXY, ALL_PROXY, and NO_PROXY rules', () => {
  const ghUrl = 'https://github.com/cloudflare/cloudflared/releases/download/2026.10.4/cloudflared-linux-amd64';
  assert.equal(resolveHttpsProxyForUrl(ghUrl, {}), '');
  assert.equal(resolveHttpsProxyForUrl(ghUrl, { HTTPS_PROXY: 'http://127.0.0.1:6152' }), 'http://127.0.0.1:6152');
  assert.equal(resolveHttpsProxyForUrl(ghUrl, { https_proxy: 'http://127.0.0.1:6152' }), 'http://127.0.0.1:6152');
  assert.equal(resolveHttpsProxyForUrl(ghUrl, { ALL_PROXY: 'https://proxy.example.com:8443' }), 'https://proxy.example.com:8443');
  assert.equal(resolveHttpsProxyForUrl(ghUrl, { HTTPS_PROXY: 'socks5://127.0.0.1:1080' }), '');
  assert.equal(resolveHttpsProxyForUrl(ghUrl, { HTTPS_PROXY: 'http://127.0.0.1:6152', NO_PROXY: 'github.com' }), '');
  assert.equal(resolveHttpsProxyForUrl(ghUrl, { HTTPS_PROXY: 'http://127.0.0.1:6152', NO_PROXY: '.github.com' }), '');
  assert.equal(resolveHttpsProxyForUrl(ghUrl, { HTTPS_PROXY: 'http://127.0.0.1:6152', NO_PROXY: 'github.com:8443' }), 'http://127.0.0.1:6152');
  assert.equal(resolveHttpsProxyForUrl(ghUrl, { HTTPS_PROXY: 'http://127.0.0.1:6152', NO_PROXY: '*' }), '');
  assert.equal(resolveHttpsProxyForUrl('http://127.0.0.1:7274/health', { HTTPS_PROXY: 'http://127.0.0.1:6152' }), '');
});

test('downloadCloudflaredAsset enforces checksums and rejects corrupt cache files', async t => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-cf-cache-'));
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));

  const asset = cloudflaredAssetFor('linux', 'x64');
  assert.ok(asset);
  assert.equal(CLOUDFLARED_RELEASE_ASSETS['linux-x64']?.sha256, asset.sha256);

  // Corrupt cached file is ignored and triggers a fresh download, whose mismatched bytes are rejected.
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
});
