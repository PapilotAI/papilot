import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Packages explicitly reviewed and allowed to run npm lifecycle install scripts.
// If a dependency update adds a new package with hasInstallScript, inspect its
// install script before adding it here.
export const ALLOWED_INSTALL_SCRIPTS = {
  'package-lock.json': new Set([
    '@google/genai',
    'electron-winstaller',
    'esbuild',
    'fsevents',
    'koffi',
    'protobufjs',
  ]),
  'engine/package-lock.json': new Set([
    'esbuild',
    'fsevents',
  ]),
  'vscode/package-lock.json': new Set([
    '@vscode/vsce-sign',
    'esbuild',
    'keytar',
  ]),
};

export function packageNameFromLockKey(key) {
  const segments = key.split('/');
  const index = segments.lastIndexOf('node_modules');
  return index >= 0 ? segments.slice(index + 1).join('/') : key;
}

export function findUnexpectedInstallScripts(lock, allowed, label = 'lockfile') {
  if (!lock || typeof lock !== 'object' || !lock.packages || typeof lock.packages !== 'object' || Array.isArray(lock.packages)) {
    throw new Error(`${label} must contain a v2/v3 "packages" object`);
  }
  const entries = Object.entries(lock.packages);
  if (entries.length === 0) {
    throw new Error(`${label} has an empty "packages" object`);
  }
  const unexpected = [];
  for (const [key, meta] of entries) {
    if (!key || !meta?.hasInstallScript) continue;
    // Prefer meta.name when present so npm aliases cannot impersonate an allowed package name.
    const name = typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : packageNameFromLockKey(key);
    if (!allowed.has(name)) {
      unexpected.push(`${name}@${meta.version ?? 'unknown'} (${key})`);
    }
  }
  return unexpected;
}

export function checkAllLockfiles() {
  const failures = [];
  for (const [lockfile, allowed] of Object.entries(ALLOWED_INSTALL_SCRIPTS)) {
    const lock = JSON.parse(fs.readFileSync(lockfile, 'utf8'));
    const unexpected = findUnexpectedInstallScripts(lock, allowed, lockfile);
    if (unexpected.length > 0) {
      failures.push(
        `Unexpected package(s) with npm install scripts in ${lockfile}. Inspect their install scripts before adding them to ALLOWED_INSTALL_SCRIPTS in scripts/check-install-scripts.mjs:\n${unexpected.join('\n')}`,
      );
    }
  }
  if (failures.length > 0) {
    throw new Error(failures.join('\n\n'));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    checkAllLockfiles();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
