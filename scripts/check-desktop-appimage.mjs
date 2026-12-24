// Verifies a built Linux AppImage carries the expected X-AppImage-* desktop
// entry fields, ELF .upd_info payload, and matching .AppImage.zsync file.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  appImageDesktopEntry,
  appImageUpdateInfo,
  parseZsyncHeaders,
  readAppImageUpdateInfo,
} from './desktop-appimage.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const appImagePath = path.resolve(process.argv[2] || '');
if (!appImagePath || !fs.existsSync(appImagePath)) {
  throw new Error('Usage: node scripts/check-desktop-appimage.mjs <path-to-AppImage>');
}

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const revision = process.env.PAPILOT_DESKTOP_REVISION?.trim() || '';

function parseDesktopEntry(content) {
  let inDesktopEntry = false;
  const entries = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      inDesktopEntry = line === '[Desktop Entry]';
      continue;
    }
    if (!inDesktopEntry) continue;
    const eq = line.indexOf('=');
    if (eq > 0) entries[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return entries;
}

async function sha1File(filePath) {
  const hash = crypto.createHash('sha1');
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return hash.digest('hex');
}

const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-appimage-check-'));
try {
  const extract = spawnSync(appImagePath, ['--appimage-extract', '*.desktop'], {
    cwd: extractDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (extract.error) throw extract.error;
  if (extract.status !== 0) {
    throw new Error(`--appimage-extract failed (${extract.status ?? extract.signal}): ${extract.stderr || extract.stdout}`);
  }
  const squashfsRoot = path.join(extractDir, 'squashfs-root');
  const desktopFiles = fs.readdirSync(squashfsRoot).filter(name => name.endsWith('.desktop'));
  assert.ok(desktopFiles.length > 0, 'AppImage should contain a root .desktop entry');
  const desktopEntries = parseDesktopEntry(fs.readFileSync(path.join(squashfsRoot, desktopFiles[0]), 'utf8'));
  const expectedDesktop = {
    ...appImageDesktopEntry(process.arch, { revision }),
    'X-AppImage-Version': pkg.version,
  };
  for (const [key, expected] of Object.entries(expectedDesktop)) {
    assert.equal(desktopEntries[key], expected, `${desktopFiles[0]} should set ${key}=${expected}`);
  }
  if (revision) {
    assert.equal(desktopEntries['X-AppImage-UpdateURL'], undefined, 'Dev builds must not advertise stable X-AppImage-UpdateURL');
  }
} finally {
  fs.rmSync(extractDir, { recursive: true, force: true });
}

const zsyncPath = `${appImagePath}.zsync`;
const actualUpdateInfo = readAppImageUpdateInfo(appImagePath);
if (revision) {
  assert.equal(actualUpdateInfo, '', 'Dev builds must not embed latest release .upd_info');
  assert.equal(fs.existsSync(zsyncPath), false, 'Dev builds must not generate a .AppImage.zsync file');
  console.log(`Verified dev AppImage desktop metadata for ${path.basename(appImagePath)}.`);
} else {
  const expectedUpdateInfo = appImageUpdateInfo(appImagePath);
  assert.equal(actualUpdateInfo, expectedUpdateInfo, 'ELF .upd_info should match gh-releases-zsync metadata');
  assert.ok(fs.existsSync(zsyncPath), `Expected companion zsync file at ${zsyncPath}`);
  const headers = parseZsyncHeaders(zsyncPath);
  const basename = path.basename(appImagePath);
  assert.equal(headers.Filename, basename, '.zsync Filename header should match the AppImage basename');
  assert.equal(headers.URL, basename, '.zsync URL header should match the AppImage basename');
  assert.equal(Number(headers.Length), fs.statSync(appImagePath).size, '.zsync Length header should match the AppImage byte size');
  const actualSha1 = await sha1File(appImagePath);
  assert.equal(headers['SHA-1']?.toLowerCase(), actualSha1, '.zsync SHA-1 header should match the finalized AppImage');
  console.log(`Verified AppImage metadata, .upd_info (${expectedUpdateInfo}), and ${path.basename(zsyncPath)}.`);
}
