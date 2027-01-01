import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// npm always includes package.json alongside the paths in "files". A missing
// server module also breaks startup in the desktop app and VS Code extension.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageFiles: string[] = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).files;
const shipped = (file: string) => file === 'package.json' || packageFiles.some(entry => file === entry || file.startsWith(`${entry}/`));
// Type-only imports vanish when tsx runs the server, so they need not ship.
const specifiers = /(?:^|[\s;])(?:import|export)\s(?!type\s)[^'"]*?from\s*['"](\.{1,2}\/[^'"]+)['"]|import\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)|^import\s*['"](\.{1,2}\/[^'"]+)['"]/gm;

function reachable(entries: string[]) {
  const seen = new Set<string>(), queue = [...entries];
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    for (const match of source.matchAll(specifiers)) {
      const target = path.relative(root, path.resolve(path.dirname(path.join(root, file)), match[1] ?? match[2] ?? match[3]!));
      if (/\.(?:[cm]?[jt]s|json)$/.test(target) && fs.existsSync(path.join(root, target))) queue.push(target.split(path.sep).join('/'));
    }
  }
  return [...seen];
}

test('every module the packaged server loads is in package.json files', () => {
  const entries = fs.readdirSync(path.join(root, 'bin')).filter(name => name.endsWith('.mjs')).map(name => `bin/${name}`);
  // main.ts loads start.ts by a computed path, so the walk starts there too.
  const modules = reachable([...entries, 'src/server/main.ts', 'src/server/start.ts']);
  assert.ok(modules.includes('src/server/shares/service.ts'), 'the import walk reaches the server modules');
  assert.deepEqual(modules.filter(file => !shipped(file)).sort(), []);
});
