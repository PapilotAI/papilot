import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const COMMIT_SHA = /^[0-9a-f]{40}$/;

function workflowFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...workflowFiles(full));
    else if (/\.ya?ml$/.test(entry.name)) results.push(full);
  }
  return results.sort();
}

function packageNameFromLockKey(key: string): string {
  const index = key.lastIndexOf('node_modules/');
  return index >= 0 ? key.slice(index + 'node_modules/'.length) : key;
}

test('every external GitHub Action in .github is pinned to a full commit SHA', () => {
  const files = [
    ...workflowFiles(path.join('.github', 'workflows')),
    ...workflowFiles(path.join('.github', 'actions')),
  ];
  assert.ok(files.length > 0, 'expected workflow or action YAML files');
  const unpinned: string[] = [];
  for (const file of files) {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const match = /^\s*(?:-\s*)?uses:\s*([^\s#]+)/.exec(lines[i]);
      if (!match) continue;
      const target = match[1].replace(/^['"]|['"]$/g, '');
      if (target.startsWith('./')) continue;
      const at = target.lastIndexOf('@');
      const ref = at >= 0 ? target.slice(at + 1) : '';
      if (!COMMIT_SHA.test(ref)) unpinned.push(`${file}:${i + 1} (${target})`);
    }
  }
  assert.deepEqual(unpinned, [], `Pin external GitHub Actions to a 40-character commit SHA:\n${unpinned.join('\n')}`);
});

test('Dependabot enforces a cooldown period on every ecosystem update rule', () => {
  const content = fs.readFileSync(path.join('.github', 'dependabot.yml'), 'utf8');
  const blocks = content.split(/(?=^[ \t]*-[ \t]+package-ecosystem:)/m).slice(1);
  assert.ok(blocks.length >= 2, 'expected github-actions and npm update rules in dependabot.yml');
  for (const block of blocks) {
    const eco = /package-ecosystem:[ \t]*["']?([^\s"']+)["']?/.exec(block)?.[1];
    assert.ok(eco, `expected package-ecosystem in block:\n${block}`);
    assert.match(block, /^[ \t]+cooldown:[ \t]*$/m, `Dependabot rule for ${eco} must define a cooldown block`);
    const days = Number(/^[ \t]+default-days:[ \t]*(\d+)[ \t]*$/m.exec(block)?.[1] ?? NaN);
    assert.ok(Number.isInteger(days) && days >= 3, `Dependabot cooldown default-days for ${eco} must be at least 3 days`);
  }
});

// Packages explicitly reviewed and allowed to run npm lifecycle install scripts.
// If a dependency update adds a new package with hasInstallScript, inspect its
// install script before adding it here.
const ALLOWED_INSTALL_SCRIPTS: Record<string, ReadonlySet<string>> = {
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

test('lockfiles do not introduce unreviewed npm install scripts', () => {
  for (const [lockfile, allowed] of Object.entries(ALLOWED_INSTALL_SCRIPTS)) {
    const lock = JSON.parse(fs.readFileSync(lockfile, 'utf8')) as {
      packages?: Record<string, { version?: string; hasInstallScript?: boolean }>;
    };
    const unexpected: string[] = [];
    for (const [key, meta] of Object.entries(lock.packages ?? {})) {
      if (!key || !meta?.hasInstallScript) continue;
      const name = packageNameFromLockKey(key);
      if (!allowed.has(name)) unexpected.push(`${name}@${meta.version ?? 'unknown'} (${key})`);
    }
    assert.deepEqual(
      unexpected,
      [],
      `Unexpected package(s) with npm install scripts in ${lockfile}. Inspect their install scripts before adding them to ALLOWED_INSTALL_SCRIPTS:\n${unexpected.join('\n')}`,
    );
  }
});
