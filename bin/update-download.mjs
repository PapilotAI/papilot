import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const DESKTOP_RELEASES = 'https://github.com/PapilotAI/papilot/releases';
export const DESKTOP_CDN_RELEASES = 'https://cdn.papilot.ai/releases';
export const MAX_INSTALLER_BYTES = 1024 ** 3;
export const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
export const DEFAULT_STALL_TIMEOUT_MS = 20_000;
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
  if (address.origin === source) return true;
  if (address.protocol !== 'https:' || address.port !== '' || address.username || address.password) return false;
  if (address.hostname === 'github.com' || address.hostname.endsWith('.githubusercontent.com')) return true;
  return address.hostname === 'cdn.papilot.ai'
    && address.pathname.startsWith('/releases/')
    && !/%(?:2e|2f|5c)/i.test(address.pathname)
    && !address.pathname.includes('\\');
}

function combinedSignal(timeoutMs, signal) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

function readChunk(reader, stallMs, signal) {
  if (!(stallMs > 0) || !Number.isFinite(stallMs)) return reader.read();
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAsyncAbort);
      fn(value);
    };
    const onAsyncAbort = () => {
      // Reject before canceling the reader: reader.cancel() resolves pending
      // reads with { done: true }, which would otherwise race ahead of cancel.
      finish(reject, new UpdateCanceledError());
      reader.cancel().catch(() => {});
    };
    const timer = setTimeout(() => {
      finish(reject, new Error('Download stalled.'));
      reader.cancel().catch(() => {});
    }, stallMs);
    // Attach handlers to reader.read() before observing abort so an already-
    // buffered chunk whose pull() synchronously aborts the signal is still
    // delivered and written before cancellation takes effect on the next read.
    reader.read().then(
      next => finish(next.done && signal?.aborted ? reject : resolve, next.done && signal?.aborted ? new UpdateCanceledError() : next),
      error => finish(reject, signal?.aborted ? new UpdateCanceledError() : error),
    );
    if (signal?.aborted) {
      reader.cancel().catch(() => {});
      queueMicrotask(() => finish(reject, new UpdateCanceledError()));
    } else if (signal) {
      signal.addEventListener('abort', onAsyncAbort, { once: true });
    }
  });
}

// Release assets redirect from github.com to GitHub's download hosts or come
// directly from cdn.papilot.ai/releases. Each hop stays on HTTPS and on those
// trusted hosts (or on the smoke test's local source).
export async function releaseAsset(url, fetcher, limit, options = {}) {
  const {
    missing = false,
    allowTestSource = true,
    signal,
    rangeStart = 0,
    expectedSize,
    timeoutMs = 300000,
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  } = options;
  const overall = combinedSignal(timeoutMs, signal);
  let address = new URL(url);
  for (let hop = 0; hop < 5; hop++) {
    if (signal?.aborted) throw new UpdateCanceledError();
    if (!trustedReleaseOrigin(address, allowTestSource)) throw new Error(INSTALL_FAILED);
    const headers = { Accept: 'application/octet-stream', 'User-Agent': 'Papilot' };
    if (rangeStart > 0) headers.Range = `bytes=${rangeStart}-`;
    const hopController = new AbortController();
    const onOverall = () => hopController.abort(overall.reason);
    if (overall.aborted) hopController.abort(overall.reason);
    else overall.addEventListener('abort', onOverall, { once: true });
    const connectTimer = setTimeout(() => {
      hopController.abort(new Error('Connection timed out.'));
    }, Math.min(connectTimeoutMs, timeoutMs));
    let response;
    try {
      response = await fetcher(address.href, { signal: hopController.signal, redirect: 'manual', headers });
    } catch (error) {
      clearTimeout(connectTimer);
      overall.removeEventListener('abort', onOverall);
      if (signal?.aborted) throw new UpdateCanceledError();
      throw error;
    }
    clearTimeout(connectTimer);
    let accepted = false;
    const cleanup = () => overall.removeEventListener('abort', onOverall);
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
        if (!range) return { response: null, resumed: false, rangeUnsatisfiable: true };
        const start = Number(range[1]);
        const end = Number(range[2]);
        const total = Number(range[3]);
        const remaining = end - start + 1;
        const rawLength = response.headers.get('content-length');
        const declaredLength = rawLength !== null && rawLength !== '' ? Number(rawLength) : null;
        if (
          !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(total)
          || start !== rangeStart
          || end < start
          || end >= total
          || total > limit
          || (expectedSize !== undefined && total !== expectedSize)
          || rangeStart + remaining > limit
          || (declaredLength !== null && (!Number.isSafeInteger(declaredLength) || declaredLength !== remaining))
        ) {
          return { response: null, resumed: false, rangeUnsatisfiable: true };
        }
        accepted = true;
        return { response, resumed: true, rangeUnsatisfiable: false, cleanup };
      }
      if (Number(response.headers.get('content-length') || 0) > limit) throw new Error(INSTALL_FAILED);
      accepted = true;
      return { response, resumed: false, rangeUnsatisfiable: false, cleanup };
    } finally {
      if (!accepted) {
        cleanup();
        await response.body?.cancel().catch(() => {});
      }
    }
  }
  throw new Error(INSTALL_FAILED);
}

export async function downloadBuffer(url, fetcher, limit, options = {}) {
  const result = await releaseAsset(url, fetcher, limit, options);
  if (!result || !result.response) return null;
  const { response, cleanup } = result;
  if (!response.body) {
    cleanup?.();
    return Buffer.alloc(0);
  }
  const total = Number(response.headers.get('content-length') || 0) || limit;
  const stallMs = Math.min(options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS, options.timeoutMs ?? 300000);
  const reader = response.body.getReader(), chunks = [];
  let size = 0, lastReport = 0;
  try {
    for (;;) {
      if (options.signal?.aborted) throw new UpdateCanceledError();
      let next;
      try { next = await readChunk(reader, stallMs, options.signal); }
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
    if (options.signal?.aborted) throw new UpdateCanceledError();
    return Buffer.concat(chunks, size);
  } finally {
    reader.releaseLock();
    await response.body.cancel().catch(() => {});
    cleanup?.();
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

async function downloadVerifiedFileOnce(url, destination, options) {
  const {
    size, sha256, fetcher = fetch, signal, onProgress,
    allowTestSource = true, resume = true, timeoutMs = 300000,
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
    stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS,
    errorMessage = INSTALL_FAILED,
  } = options;
  const part = `${destination}.part`;
  const freshPart = `${destination}.fresh.part`;
  const meta = `${destination}.part.json`;
  const removePart = () => {
    fs.rmSync(part, { force: true });
    fs.rmSync(freshPart, { force: true });
    fs.rmSync(meta, { force: true });
  };
  fs.rmSync(freshPart, { force: true });

  let existingBytes = 0;
  if (resume && fs.existsSync(part) && fs.existsSync(meta)) {
    try {
      const metaStat = fs.lstatSync(meta);
      const stat = fs.lstatSync(part);
      const saved = metaStat.isFile() && !metaStat.isSymbolicLink() ? JSON.parse(fs.readFileSync(meta, 'utf8')) : null;
      // Match by exact (size, sha256) so an interrupted download can resume
      // seamlessly across mirrors serving identical release bytes.
      if (saved?.size === size && saved?.sha256 === sha256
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
    asset = await releaseAsset(url, fetcher, size, {
      allowTestSource, signal, rangeStart: existingBytes, expectedSize: size, timeoutMs, connectTimeoutMs,
    });
    if (signal?.aborted) {
      asset?.cleanup?.();
      await asset?.response?.body?.cancel?.().catch(() => {});
      throw new UpdateCanceledError();
    }
    if (asset?.rangeUnsatisfiable) {
      asset = await releaseAsset(url, fetcher, size, {
        allowTestSource, signal, rangeStart: 0, expectedSize: size, timeoutMs, connectTimeoutMs,
      });
      if (signal?.aborted) {
        asset?.cleanup?.();
        await asset?.response?.body?.cancel?.().catch(() => {});
        throw new UpdateCanceledError();
      }
    }
  } catch (error) {
    if (isUpdateCanceled(error) || signal?.aborted) throw new UpdateCanceledError();
    throw new Error(errorMessage);
  }
  if (!asset?.response?.body) {
    asset?.cleanup?.();
    throw new Error(errorMessage);
  }

  const resumed = asset.resumed && existingBytes > 0;
  // When an existing valid .part is on disk and the server ignored Range or
  // returned 416/malformed 206, stage the fresh download separately so
  // cancellation before surpassing existingBytes preserves the resumable .part.
  const stagingFresh = !resumed && existingBytes > 0;
  const activePart = stagingFresh ? freshPart : part;

  const stallMs = Math.min(stallTimeoutMs, timeoutMs);
  let corrupted = false;
  let handle = null;
  let reader = null;
  let downloaded = resumed ? existingBytes : 0;
  try {
    if (!stagingFresh) {
      try {
        if (fs.lstatSync(meta).isSymbolicLink()) fs.rmSync(meta, { force: true });
      } catch {}
      fs.writeFileSync(meta, JSON.stringify({ url, size, sha256 }), { mode: 0o600 });
    }
    const hash = resumed ? await hashFile(part, signal) : createHash('sha256');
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

    handle = await fsp.open(activePart, resumed ? 'a' : 'w', 0o600);
    for (;;) {
      if (signal?.aborted) throw new UpdateCanceledError();
      let next;
      try { next = await readChunk(reader, stallMs, signal); }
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
    if (signal?.aborted) throw new UpdateCanceledError();
    if (downloaded !== size || hash.digest('hex') !== sha256) {
      corrupted = true;
      throw new Error(errorMessage);
    }
    fs.renameSync(activePart, destination);
    removePart();
    report(true);
    return destination;
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    const canceled = isUpdateCanceled(error) || Boolean(signal?.aborted);
    if (stagingFresh) {
      if (downloaded > existingBytes && !corrupted) {
        try {
          if (fs.lstatSync(meta).isSymbolicLink()) fs.rmSync(meta, { force: true });
        } catch {}
        fs.renameSync(activePart, part);
        fs.writeFileSync(meta, JSON.stringify({ url, size, sha256 }), { mode: 0o600 });
      } else {
        fs.rmSync(activePart, { force: true });
      }
    } else if (corrupted) {
      removePart();
    }
    if (canceled) throw new UpdateCanceledError();
    const failure = new Error(errorMessage);
    if (corrupted && resumed) failure.retriableFresh = true;
    throw failure;
  } finally {
    if (reader) {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    } else {
      await asset.response.body.cancel().catch(() => {});
    }
    asset.cleanup?.();
  }
}

// Streams a release artifact to disk with HTTP Range resume, mirror fallback,
// live progress callbacks, AbortSignal cancellation (preserving .part for
// resume) and strict exact-size + SHA-256 verification before atomic promotion.
export async function downloadVerifiedFile(url, destination, options) {
  const {
    size, sha256, signal, onProgress, fallbackUrls = [],
    errorMessage = INSTALL_FAILED,
  } = options;
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_INSTALLER_BYTES || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error(errorMessage);
  }
  const folder = path.dirname(destination);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });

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

  const candidates = [];
  for (const candidate of [url, ...(Array.isArray(fallbackUrls) ? fallbackUrls : [])]) {
    if (typeof candidate === 'string' && candidate && !candidates.includes(candidate)) candidates.push(candidate);
  }
  if (!candidates.length) throw new Error(errorMessage);

  let lastError = null;
  for (const candidate of candidates) {
    if (signal?.aborted) throw new UpdateCanceledError();
    try {
      return await downloadVerifiedFileOnce(candidate, destination, { ...options, errorMessage });
    } catch (error) {
      if (isUpdateCanceled(error) || signal?.aborted) throw new UpdateCanceledError();
      if (error?.retriableFresh) {
        try {
          return await downloadVerifiedFileOnce(candidate, destination, { ...options, resume: false, errorMessage });
        } catch (retryError) {
          if (isUpdateCanceled(retryError) || signal?.aborted) throw new UpdateCanceledError();
          lastError = retryError;
          continue;
        }
      }
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(errorMessage);
}
