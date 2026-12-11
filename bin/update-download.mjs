import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const DESKTOP_RELEASES = 'https://github.com/PapilotAI/papilot/releases';
export const MAX_INSTALLER_BYTES = 1024 ** 3;
export const INSTALL_FAILED = 'The new version could not be installed. Check the connection and available disk space, then retry.';

export const DESKTOP_ASSET_SUFFIXES = {
  'mac-arm64-dmg': 'mac-arm64.dmg',
  'mac-arm64-zip': 'mac-arm64.zip',
  'mac-x64-dmg': 'mac-x64.dmg',
  'mac-x64-zip': 'mac-x64.zip',
  'linux-x64-appimage': 'linux-x86_64.AppImage',
  'linux-x64-deb': 'linux-amd64.deb',
  'win-x64-nsis': 'win-x64.exe',
  'win-x64-portable': 'win-x64-portable.exe',
  'win-arm64-nsis': 'win-arm64.exe',
  'win-arm64-portable': 'win-arm64-portable.exe',
};

export class UpdateCanceledError extends Error {
  constructor(message = 'The update download was canceled.') {
    super(message);
    this.name = 'UpdateCanceledError';
  }
}

export function isUpdateCanceled(error) {
  return error instanceof UpdateCanceledError || error?.name === 'UpdateCanceledError';
}

export function desktopAssetKeyFor(platform, arch, options = {}) {
  if (platform === 'darwin') {
    if (arch !== 'arm64' && arch !== 'x64') return null;
    return `mac-${arch}-${options.macZip ? 'zip' : 'dmg'}`;
  }
  if (platform === 'win32') {
    if (arch !== 'x64' && arch !== 'arm64') return null;
    return `win-${arch}-${options.portable ? 'portable' : 'nsis'}`;
  }
  if (platform === 'linux') {
    if (arch !== 'x64') return null;
    return options.deb ? 'linux-x64-deb' : 'linux-x64-appimage';
  }
  return null;
}

export function desktopAssetFilename(version, assetKey) {
  const suffix = DESKTOP_ASSET_SUFFIXES[assetKey];
  if (!suffix || typeof version !== 'string') return null;
  const dev = /^(\d+\.\d+\.\d+)-dev\.([a-f0-9]{40})$/.exec(version);
  if (dev) return `Papilot-${dev[1]}-dev.${dev[2].slice(0, 7)}-${suffix}`;
  if (/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version)) return `Papilot-${version}-${suffix}`;
  return null;
}

export function validDesktopAssetName(name, assetKey) {
  const suffix = DESKTOP_ASSET_SUFFIXES[assetKey];
  if (!suffix || typeof name !== 'string') return false;
  const escaped = suffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^Papilot-(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)(?:-dev\\.[a-f0-9]{7})?-${escaped}$`).test(name);
}

export function trustedReleaseOrigin(address, allowTestSource = true) {
  const source = allowTestSource && process.env.PAPILOT_DESKTOP_UPDATE_SOURCE
    ? new URL(process.env.PAPILOT_DESKTOP_UPDATE_SOURCE).origin : null;
  return address.origin === source
    || (address.protocol === 'https:' && (address.hostname === 'github.com' || address.hostname.endsWith('.githubusercontent.com')));
}

function combinedSignal(timeoutMs, signal) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

// Release assets redirect from github.com to GitHub's download hosts. Each hop
// stays on HTTPS and on those hosts (or on the smoke test's local source).
export async function releaseAsset(url, fetcher, limit, options = {}) {
  const { missing = false, allowTestSource = true, signal, rangeStart = 0, timeoutMs = 300000 } = options;
  let address = new URL(url);
  for (let hop = 0; hop < 5; hop++) {
    if (signal?.aborted) throw new UpdateCanceledError();
    if (!trustedReleaseOrigin(address, allowTestSource)) throw new Error(INSTALL_FAILED);
    const headers = { Accept: 'application/octet-stream', 'User-Agent': 'Papilot' };
    if (rangeStart > 0) headers.Range = `bytes=${rangeStart}-`;
    let response;
    try {
      response = await fetcher(address.href, { signal: combinedSignal(timeoutMs, signal), redirect: 'manual', headers });
    } catch (error) {
      if (signal?.aborted) throw new UpdateCanceledError();
      throw error;
    }
    let accepted = false;
    try {
      const location = response.headers.get('location');
      if (response.status >= 300 && response.status < 400 && location) {
        address = new URL(location, address);
        continue;
      }
      if (missing && response.status === 404) return null;
      if (rangeStart > 0 && response.status === 416) {
        return { response: null, resumed: false, rangeUnsatisfiable: true };
      }
      if (!response.ok) throw new Error(INSTALL_FAILED);
      if (rangeStart > 0 && response.status === 206) {
        const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') || '');
        if (!range || Number(range[1]) !== rangeStart || Number(range[3]) > limit) throw new Error(INSTALL_FAILED);
        const remaining = Number(range[2]) - Number(range[1]) + 1;
        if (remaining < 0 || rangeStart + remaining > limit) throw new Error(INSTALL_FAILED);
        accepted = true;
        return { response, resumed: true, rangeUnsatisfiable: false };
      }
      if (Number(response.headers.get('content-length') || 0) > limit) throw new Error(INSTALL_FAILED);
      accepted = true;
      return { response, resumed: false, rangeUnsatisfiable: false };
    } finally {
      if (!accepted) await response.body?.cancel().catch(() => {});
    }
  }
  throw new Error(INSTALL_FAILED);
}

export async function downloadBuffer(url, fetcher, limit, options = {}) {
  const result = await releaseAsset(url, fetcher, limit, options);
  if (!result || !result.response) return null;
  const { response } = result;
  if (!response.body) return Buffer.alloc(0);
  const total = Number(response.headers.get('content-length') || 0) || limit;
  const reader = response.body.getReader(), chunks = [];
  let size = 0, lastReport = 0;
  try {
    for (;;) {
      if (options.signal?.aborted) throw new UpdateCanceledError();
      let next;
      try { next = await reader.read(); }
      catch (error) { if (options.signal?.aborted) throw new UpdateCanceledError(); throw error; }
      if (next.done) break;
      const value = next.value;
      // Count decoded bytes before retaining them: Content-Length can be
      // missing or describe compressed data rather than the fetched body.
      size += value.byteLength;
      if (size > limit) throw new Error(INSTALL_FAILED);
      chunks.push(value);
      if (options.onProgress) {
        const now = Date.now();
        if (now - lastReport >= 150 || size === total) {
          lastReport = now;
          options.onProgress(size, Math.max(size, total));
        }
      }
    }
    return Buffer.concat(chunks, size);
  } finally {
    reader.releaseLock();
    await response.body.cancel().catch(() => {});
  }
}

async function hashFile(filePath, signal) {
  const hash = createHash('sha256');
  const stream = fs.createReadStream(filePath);
  for await (const chunk of stream) {
    if (signal?.aborted) { stream.destroy(); throw new UpdateCanceledError(); }
    hash.update(chunk);
  }
  return hash;
}

// Streams a release artifact to disk with HTTP Range resume, live progress
// callbacks, AbortSignal cancellation (preserving .part for resume) and
// strict exact-size + SHA-256 verification before atomic promotion.
export async function downloadVerifiedFile(url, destination, options) {
  const {
    size, sha256, fetcher = fetch, signal, onProgress,
    allowTestSource = true, resume = true, timeoutMs = 300000,
    errorMessage = INSTALL_FAILED,
  } = options;
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_INSTALLER_BYTES || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error(errorMessage);
  }
  const folder = path.dirname(destination);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const part = `${destination}.part`;
  const meta = `${destination}.part.json`;
  const removePart = () => {
    fs.rmSync(part, { force: true });
    fs.rmSync(meta, { force: true });
  };

  // If the final verified file is already present on disk, reuse it after verifying.
  if (fs.existsSync(destination)) {
    try {
      const stat = fs.lstatSync(destination);
      if (stat.isFile() && !stat.isSymbolicLink() && stat.size === size) {
        const existingHash = (await hashFile(destination, signal)).digest('hex');
        if (existingHash === sha256) {
          onProgress?.(size, size);
          return destination;
        }
      }
    } catch (error) {
      if (isUpdateCanceled(error)) throw error;
    }
    fs.rmSync(destination, { force: true });
  }

  let existingBytes = 0;
  if (resume && fs.existsSync(part) && fs.existsSync(meta)) {
    try {
      const metaStat = fs.lstatSync(meta);
      const stat = fs.lstatSync(part);
      const saved = metaStat.isFile() && !metaStat.isSymbolicLink() ? JSON.parse(fs.readFileSync(meta, 'utf8')) : null;
      if (saved?.url === url && saved?.size === size && saved?.sha256 === sha256
        && stat.isFile() && !stat.isSymbolicLink() && stat.size > 0 && stat.size <= size) {
        existingBytes = stat.size;
      } else removePart();
    } catch { removePart(); }
  } else removePart();

  // Already downloaded all bytes to .part before interruption: just verify.
  if (existingBytes === size) {
    const hash = await hashFile(part, signal);
    if (hash.digest('hex') === sha256) {
      fs.renameSync(part, destination);
      fs.rmSync(meta, { force: true });
      onProgress?.(size, size);
      return destination;
    }
    removePart();
    existingBytes = 0;
  }

  if (existingBytes > 0) onProgress?.(existingBytes, size);

  let asset;
  try {
    asset = await releaseAsset(url, fetcher, size, { allowTestSource, signal, rangeStart: existingBytes, timeoutMs });
    if (asset?.rangeUnsatisfiable) {
      removePart();
      existingBytes = 0;
      asset = await releaseAsset(url, fetcher, size, { allowTestSource, signal, rangeStart: 0, timeoutMs });
    }
  } catch (error) {
    if (isUpdateCanceled(error)) throw error;
    throw new Error(errorMessage);
  }
  if (!asset?.response?.body) throw new Error(errorMessage);

  const resumed = asset.resumed && existingBytes > 0;
  if (!resumed && existingBytes > 0) {
    removePart();
    existingBytes = 0;
  }

  let corrupted = false;
  let handle = null;
  let reader = null;
  try {
    try {
      if (fs.lstatSync(meta).isSymbolicLink()) fs.rmSync(meta, { force: true });
    } catch {}
    fs.writeFileSync(meta, JSON.stringify({ url, size, sha256 }), { mode: 0o600 });
    const hash = resumed ? await hashFile(part, signal) : createHash('sha256');
    let downloaded = resumed ? existingBytes : 0;
    let lastReport = 0;
    reader = asset.response.body.getReader();
    const report = (force = false) => {
      if (!onProgress) return;
      const now = Date.now();
      if (force || now - lastReport >= 150) {
        lastReport = now;
        onProgress(downloaded, size);
      }
    };
    report(true);

    handle = await fsp.open(part, resumed ? 'a' : 'w', 0o600);
    for (;;) {
      if (signal?.aborted) throw new UpdateCanceledError();
      let next;
      try { next = await reader.read(); }
      catch (error) {
        if (signal?.aborted) throw new UpdateCanceledError();
        throw error;
      }
      if (next.done) break;
      const value = next.value;
      if (downloaded + value.byteLength > size) {
        corrupted = true;
        throw new Error(errorMessage);
      }
      let offset = 0;
      while (offset < value.byteLength) {
        const { bytesWritten } = await handle.write(value, offset, value.byteLength - offset);
        if (bytesWritten <= 0) {
          corrupted = true;
          throw new Error(errorMessage);
        }
        offset += bytesWritten;
      }
      downloaded += value.byteLength;
      hash.update(value);
      report(downloaded === size);
    }
    await handle.close();
    handle = null;
    if (downloaded !== size || hash.digest('hex') !== sha256) {
      corrupted = true;
      throw new Error(errorMessage);
    }
    fs.renameSync(part, destination);
    fs.rmSync(meta, { force: true });
    report(true);
    return destination;
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    if (corrupted) removePart();
    if (isUpdateCanceled(error) || signal?.aborted) throw new UpdateCanceledError();
    throw new Error(errorMessage);
  } finally {
    if (reader) {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    } else {
      await asset.response.body.cancel().catch(() => {});
    }
  }
}
