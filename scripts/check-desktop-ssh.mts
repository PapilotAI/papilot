import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startSsh } from '../desktop/ssh.js';
import { DESKTOP_TOKEN, SSH_TOKEN } from '../desktop/ssh-proxy.js';

const [assets, log, expectedHome] = process.argv.slice(2);
const abort = new AbortController();
const descriptor = path.join(expectedHome, '.local/share/papilot-ssh/data/connection.json');
async function shutdownFixture() {
  if (!fs.existsSync(descriptor)) return;
  const { token, port } = JSON.parse(fs.readFileSync(descriptor, 'utf8'));
  // This fixture puts both ends on the runner. Wait for the real server's
  // relay cooldown, then let it close its own store before removing the home.
  const url = `http://127.0.0.1:${port}/api/ssh/replace`;
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline && fs.existsSync(descriptor)) {
    const response = await fetch(url, { method: 'POST', headers: { [SSH_TOKEN]: token, 'x-papilot-ssh-control': 'replace' },
      signal: AbortSignal.timeout(2000) }).catch(() => undefined);
    if (response) await response.arrayBuffer();
    await delay(500);
  }
  assert.equal(fs.existsSync(descriptor), false, 'the detached test backend shut down');
}
try {
  let workspace: string | undefined;
  for (const phase of ['install', 'reconnect', 'restart']) {
    if (phase === 'restart') await shutdownFixture();
    let uploading = false;
    const ssh = await startSsh({ host: 'papilot-ci', assets, port: 0, log, signal: abort.signal,
      whenUploading: () => { uploading = true; } });
    try {
      assert.equal(uploading, phase === 'install', 'only the first connection uploads the server archive');
      assert.equal(ssh.connected(), true);
      if (workspace) assert.equal(ssh.workspace, workspace);
      workspace = ssh.workspace;
      const headers = { [DESKTOP_TOKEN]: ssh.key };
      const response = await fetch(ssh.origin + '/api/health', { headers });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).name, 'Papilot');
      const state = await fetch(ssh.origin + '/api/state', { headers });
      assert.equal(state.status, 200);
      const [project] = (await state.json()).projects;
      assert.ok(fs.realpathSync(project.path).startsWith(fs.realpathSync(expectedHome) + '/'), project.path);
    } finally { await ssh.stop(); }
  }
  // Simulate losing the daemon's lease in the disposable remote home.
  // A hard crash would leave the connection descriptor behind.
  fs.rmdirSync(path.join(path.dirname(descriptor), 'server.lock'));
  const deadline = Date.now() + 30000;
  while (fs.existsSync(descriptor) && Date.now() < deadline) await delay(250);
  assert.equal(fs.existsSync(descriptor), false, 'a lost lock triggers a clean backend shutdown');
  console.log(`PASS: install, reconnect, restart and handle lock loss through OpenSSH on ${process.platform}`);
} catch (error) {
  if (fs.existsSync(log)) console.error(fs.readFileSync(log, 'utf8'));
  throw error;
} finally { abort.abort(); await shutdownFixture(); }
