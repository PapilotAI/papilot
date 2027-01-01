import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

// The npm package runs the server from its sources, so a module that `files`
// leaves out only fails once it is installed.
test('the npm package contains every module that its sources import', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const { files } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { files: string[] };
  const shipped = new Set([path.join(root, 'package.json')]);
  const add = (file: string) => {
    if (!fs.existsSync(file) || path.basename(file) === 'node_modules' || path.basename(file) === 'dist') return;
    if (fs.statSync(file).isDirectory()) for (const name of fs.readdirSync(file)) add(path.join(file, name));
    else shipped.add(file);
  };
  for (const name of files) add(path.join(root, name));
  const missing: string[] = [];
  let imports = 0;
  for (const file of shipped) {
    if (!/\.(?:mjs|ts|tsx)$/.test(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    for (const match of text.matchAll(/^(?:import|export)\s+(?!type\b)(?:[^'";]*?\bfrom\s*)?['"](\.[^'"]+)['"]|\bimport\(\s*['"](\.[^'"]+)['"]\s*\)/gm)) {
      const name = match[1] ?? match[2];
      if (/\bdist\//.test(name)) continue;
      imports++;
      if (!shipped.has(path.resolve(path.dirname(file), name))) missing.push(path.relative(root, file) + ' imports ' + name);
    }
  }
  assert.ok(imports > 500, 'the sources are read');
  assert.deepEqual(missing, []);
});