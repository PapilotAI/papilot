import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { tarCommand } from './agent-paths.mjs';

export const CLOUDFLARED_VERSION = '2026.10.4';
const MAX_DOWNLOAD_BYTES = 128 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_REDIRECTS = 5;

export const CLOUDFLARED_RELEASE_ASSETS = {
  'darwin-arm64': {
    url: 'https://github.com/cloudflare/cloudflared/releases/download/2026.10.4/cloudflared-darwin-arm64.tgz',
    sha256: '68b6bc4080ac1330234db2a9002d07f98b000537a1bd531a687b660d4160fa7f',
    archive: 'tgz',
  },
  'darwin-x64': {
    url: 'https://github.com/cloudflare/cloudflared/releases/download/2026.10.4/cloudflared-darwin-amd64.tgz',
    sha256: 'f11fbef4207d715892331917dafd437f032cf4b7137ed64dea3008338c1c613d',
    archive: 'tgz',
  },
  'linux-arm64': {
    url: 'https://github.com/cloudflare/cloudflared/releases/download/2026.10.4/cloudflared-linux-arm64',
    sha256: '2b7203b4fb0ba28a0c1e12f8855ce2c25f76d266a8d5edafac5540b6812acff6',
    archive: 'binary',
  },
  'linux-x64': {
    url: 'https://github.com/cloudflare/cloudflared/releases/download/2026.10.4/cloudflared-linux-amd64',
    sha256: 'ae5e8add7884b0531d66bbca4570d1de491ff6da51e4ebe7eb160cdf241d9e42',
    archive: 'binary',
  },
  'win32-x64': {
    url: 'https://github.com/cloudflare/cloudflared/releases/download/2026.10.4/cloudflared-windows-amd64.exe',
    sha256: '411b16d40c8d872243efeb52c550053d00af0a8a97fbb32e730fb8aba429eaa8',
    archive: 'binary',
  },
  'win32-arm64': {
    url: 'https://github.com/cloudflare/cloudflared/releases/download/2026.10.4/cloudflared-windows-amd64.exe',
    sha256: '411b16d40c8d872243efeb52c550053d00af0a8a97fbb32e730fb8aba429eaa8',
    archive: 'binary',
  },
};

export function cloudflaredBinaryName(platform = process.platform) {
  return platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
}

export function cloudflaredAssetFor(platform = process.platform, arch = process.arch) {
  return CLOUDFLARED_RELEASE_ASSETS[`${platform}-${arch}`] ?? null;
}

function isBypassedByNoProxy(hostname, port, noProxyRaw) {
  const raw = (noProxyRaw || '').trim();
  if (!raw) return false;
  const host = hostname.toLowerCase();
  for (const token of raw.split(',')) {
    const entry = token.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    const colon = entry.lastIndexOf(':');
    const hasPort = colon > 0 && !entry.includes(']');
    const entryHost = (hasPort ? entry.slice(0, colon) : entry).replace(/^\./, '');
    const entryPort = hasPort ? entry.slice(colon + 1) : '';
    if (entryPort && entryPort !== port) continue;
    if (host === entryHost || host.endsWith(`.${entryHost}`)) return true;
  }
  return false;
}

export function resolveHttpsProxyForUrl(targetUrl, env = process.env) {
  const parsed = new URL(targetUrl);
  if (parsed.protocol !== 'https:') return '';
  const port = parsed.port || '443';
  if (isBypassedByNoProxy(parsed.hostname, port, env.NO_PROXY || env.no_proxy)) return '';
  const candidate = (env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy || '').trim();
  return /^https?:\/\//i.test(candidate) ? candidate : '';
}

async function downloadHttpsWithProxy(initialUrl, env, timeoutMs = DOWNLOAD_TIMEOUT_MS) {
  let currentUrl = new URL(initialUrl);
  const deadline = Date.now() + timeoutMs;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (currentUrl.protocol !== 'https:') {
      throw new Error(`Refusing non-HTTPS cloudflared redirect: ${currentUrl.protocol}`);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error('Timed out while downloading cloudflared.');
    }
    const proxy = resolveHttpsProxyForUrl(currentUrl.href, env);
    const agent = proxy ? new HttpsProxyAgent(proxy) : undefined;

    const result = await new Promise((resolve, reject) => {
      const req = https.get(currentUrl, {
        agent,
        headers: { 'User-Agent': 'Papilot', Accept: 'application/octet-stream' },
        timeout: remaining,
      }, res => {
        const status = res.statusCode ?? 0;
        const location = res.headers.location;
        if (status >= 300 && status < 400 && location) {
          res.resume();
          resolve({ redirect: new URL(location, currentUrl) });
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          reject(new Error(`Could not download cloudflared (${status}).`));
          return;
        }
        const chunks = [];
        let total = 0;
        res.on('data', chunk => {
          total += chunk.length;
          if (total > MAX_DOWNLOAD_BYTES) {
            req.destroy(new Error('Downloaded cloudflared binary exceeded maximum expected size.'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => resolve({ bytes: Buffer.concat(chunks) }));
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new Error('Timed out while downloading cloudflared.')));
      req.on('error', reject);
    });

    if (result.redirect) {
      currentUrl = result.redirect;
      continue;
    }
    return result.bytes;
  }
  throw new Error('Too many redirects while downloading cloudflared.');
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function writeBufferAtomically(filePath, bytes, mode = 0o644) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  let renamed = false;
  try {
    fs.writeFileSync(tmp, bytes, { mode });
    fs.renameSync(tmp, filePath);
    renamed = true;
  } finally {
    if (!renamed) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    }
  }
}

export async function downloadCloudflaredAsset(options = {}) {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const env = options.env ?? process.env;
  const key = `${platform}-${arch}`;
  const asset = CLOUDFLARED_RELEASE_ASSETS[key];
  if (!asset) {
    throw new Error(`No pinned cloudflared release asset for ${key}.`);
  }

  const cacheFile = options.cacheDir
    ? path.join(options.cacheDir, `cloudflared-${CLOUDFLARED_VERSION}-${key}-${asset.sha256.slice(0, 12)}.${asset.archive === 'tgz' ? 'tgz' : 'bin'}`)
    : null;
  if (cacheFile && fs.existsSync(cacheFile)) {
    try {
      const cached = fs.readFileSync(cacheFile);
      if (sha256Hex(cached) === asset.sha256) {
        return { asset, bytes: cached, fromCache: true };
      }
    } catch {
      // Ignore unreadable cache file and fall back to fresh download.
    }
  }

  let bytes;
  const hasCustomFetcher = typeof options.fetcher === 'function' && options.fetcher !== fetch;
  if (!hasCustomFetcher && resolveHttpsProxyForUrl(asset.url, env)) {
    bytes = await downloadHttpsWithProxy(asset.url, env);
  } else {
    const activeFetch = options.fetcher ?? fetch;
    const response = await activeFetch(asset.url, { redirect: 'follow', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!response.ok) {
      throw new Error(`Could not download cloudflared (${response.status}).`);
    }
    bytes = Buffer.from(await response.arrayBuffer());
  }

  if (sha256Hex(bytes) !== asset.sha256) {
    throw Object.assign(new Error('Downloaded cloudflared checksum did not match the pinned release.'), { code: 'CLOUDFLARED_CHECKSUM_MISMATCH' });
  }
  if (cacheFile) {
    try {
      writeBufferAtomically(cacheFile, bytes, 0o644);
    } catch {
      // Cache persistence is best-effort.
    }
  }
  return { asset, bytes, fromCache: false };
}

export async function installCloudflaredToPath(options) {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const { asset, bytes, fromCache } = await downloadCloudflaredAsset({
    platform,
    arch,
    cacheDir: options.cacheDir,
    fetcher: options.fetcher,
    env: options.env,
  });

  const binaryName = cloudflaredBinaryName(platform);
  const targetPath = options.targetPath;
  fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: options.dirMode ?? 0o755 });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-cloudflared-'));
  try {
    let extractedPath;
    if (asset.archive === 'tgz') {
      const archivePath = path.join(tmpDir, 'cloudflared.tgz');
      fs.writeFileSync(archivePath, bytes);
      const extract = spawnSync(tarCommand(), ['-xzf', archivePath, '-C', tmpDir], { encoding: 'utf8', timeout: 30_000 });
      if (extract.status !== 0) {
        throw new Error(`Could not extract cloudflared archive: ${extract.stderr || extract.stdout || 'tar failed'}`);
      }
      extractedPath = path.join(tmpDir, binaryName);
      if (!fs.existsSync(extractedPath)) {
        throw Object.assign(new Error('Extracted cloudflared archive did not contain the binary.'), { code: 'CLOUDFLARED_ARCHIVE_MISSING_BINARY' });
      }
    } else {
      extractedPath = path.join(tmpDir, binaryName);
      fs.writeFileSync(extractedPath, bytes);
    }
    if (platform !== 'win32') fs.chmodSync(extractedPath, 0o755);
    const stagingPath = `${targetPath}.${randomUUID()}.tmp`;
    let renamed = false;
    try {
      fs.copyFileSync(extractedPath, stagingPath);
      if (platform !== 'win32') fs.chmodSync(stagingPath, 0o755);
      fs.renameSync(stagingPath, targetPath);
      renamed = true;
    } finally {
      if (!renamed) {
        try { fs.rmSync(stagingPath, { force: true }); } catch { /* ignore */ }
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  return { targetPath, version: CLOUDFLARED_VERSION, fromCache };
}
