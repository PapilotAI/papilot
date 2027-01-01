import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { PNG } from 'pdf-lib/cjs/utils/png.js';
import { guard } from '../src/server/access.ts';
import type { ConnectService } from '../src/server/connect/service.ts';
import { registerFrontend } from '../src/server/frontend.ts';

const manifest = JSON.parse(readFileSync(new URL('../public/manifest.webmanifest', import.meta.url), 'utf8'));
const icon = (src: string) => PNG.load(readFileSync(new URL('../public' + src, import.meta.url)));

test('the web app manifest installs the workspace as a standalone app', () => {
  assert.equal(manifest.id, '/');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.short_name, 'Papilot');
  for (const { src, sizes } of manifest.icons) {
    const { width, height } = icon(src);
    assert.equal(`${width}x${height}`, sizes, src);
  }
  const offered = manifest.icons.map(({ sizes, purpose = 'any' }: { sizes: string; purpose?: string }) => `${purpose} ${sizes}`);
  for (const required of ['any 192x192', 'any 512x512', 'maskable 512x512']) assert.ok(offered.includes(required), required);
});

test('icons shown as is keep the tile shape and the maskable icon keeps the mark inside the safe zone', () => {
  const tile = icon('/icons/icon-512.png');
  assert.equal(tile.alphaChannel?.[0], 0, 'Transparent outside the rounded tile');
  assert.equal(tile.alphaChannel?.[256 * 512 + 256], 255);

  // Launcher masks may crop a maskable icon down to a centred circle with 40%
  // of its width as radius. The background must reach every edge, and no part
  // of the mark may sit outside that circle.
  const { width, rgbChannel, alphaChannel } = icon('/icons/icon-maskable-512.png');
  const centre = width / 2, radius = width * 0.4;
  let transparent = 0, outside = 0, inside = 0;
  for (let y = 0; y < width; y++) {
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      if ((alphaChannel?.[index] ?? 255) < 255) transparent++;
      const [r, g] = rgbChannel.subarray(index * 3, index * 3 + 2);
      // The ice-blue background never drops below r 201, g 222; the navy,
      // blue and coral stripes all do.
      if (r >= 180 && g >= 200) continue;
      if (Math.hypot(x + 0.5 - centre, y + 0.5 - centre) > radius) outside++;
      else inside++;
    }
  }
  assert.equal(transparent, 0);
  assert.equal(outside, 0);
  assert.ok(inside > width * width * 0.05, 'The mark is drawn');
});

test('browsers fetch the manifest and icons through Papilot Connect before signing in', async () => {
  // Browsers request manifests without cookies, so these requests never carry
  // the Connect session even after the user has signed in.
  const connect = { tunnelHostname: () => 'tunnel.example', authenticateRequest: () => null, identity: { environmentId: 'local' } } as unknown as ConnectService;
  const app = Fastify();
  guard(app, { listener: { kind: 'local', port: 7274, publicOrigin: '', owner: '' }, csrf: 'csrf', connect });
  app.get('/api/state', () => ({}));
  await registerFrontend(app, fileURLToPath(new URL('../public/', import.meta.url)));
  try {
    const get = (url: string) => app.inject({ url, headers: { host: 'tunnel.example' } });
    assert.equal((await get('/api/state')).statusCode, 401);
    const response = await get('/manifest.webmanifest');
    assert.equal(response.statusCode, 200);
    assert.match(String(response.headers['content-type']), /^application\/manifest\+json/);
    assert.deepEqual(response.json(), manifest);
    for (const { src } of manifest.icons) {
      const image = await get(src);
      assert.equal(image.statusCode, 200, src);
      assert.equal(image.headers['content-type'], 'image/png', src);
    }
  } finally {
    await app.close();
  }
});
