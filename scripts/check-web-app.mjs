import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import staticFiles from '@fastify/static';
import { chromium } from './playwright.mjs';

// Asks the browser itself whether the built workspace can be installed as an
// app: Chromium parses the linked manifest, loads its icons and reports any
// installability error. A persistent profile avoids the incognito refusal.
const server = Fastify();
await server.register(staticFiles, { root: path.resolve('dist') });
await server.listen({ host: '127.0.0.1', port: 0 });
const origin = `http://127.0.0.1:${server.server.address().port}`;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-web-app-'));
const context = await chromium.launchPersistentContext(profile, { channel: process.env.PAPILOT_BROWSER_CHANNEL || 'chrome', headless: true });

try {
  const page = context.pages()[0] ?? await context.newPage();
  // The check only needs the document head; the workspace API is absent here.
  await page.route('**/api/**', route => route.fulfill({ status: 503, json: { error: 'offline' } }));
  await page.goto(origin);
  const cdp = await context.newCDPSession(page);
  const { url, errors, data } = await cdp.send('Page.getAppManifest');
  assert.equal(url, `${origin}/manifest.webmanifest`);
  assert.deepEqual(errors, []);
  assert.equal(JSON.parse(data).display, 'standalone');
  let installability = [];
  for (let attempt = 0; attempt < 20; attempt++) {
    ({ installabilityErrors: installability } = await cdp.send('Page.getInstallabilityErrors'));
    if (!installability.length) break;
    await page.waitForTimeout(250);
  }
  assert.deepEqual(installability, []);
  console.log('PASS: Chromium finds the workspace installable from its manifest and icons');
} finally {
  await context.close();
  await server.close();
  fs.rmSync(profile, { recursive: true, force: true });
}
