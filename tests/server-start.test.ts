import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-start-'));
process.env.PAPILOT_DATA = DATA;
test.after(() => fs.rmSync(DATA, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

// pdf-lib and its fonts would add about a tenth to the time a start takes.
test('the server starts without loading pdf-lib', async () => {
  const loaded = () => Object.keys(createRequire(import.meta.url).cache).filter(file => /[\\/]node_modules[\\/]pdf-lib[\\/]/.test(file));
  await import('../src/server/app.ts');
  assert.deepEqual(loaded(), []);
  await import('../src/server/annotated-pdf.ts');
  assert.ok(loaded().length, 'the check sees pdf-lib once a PDF needs it');
});
