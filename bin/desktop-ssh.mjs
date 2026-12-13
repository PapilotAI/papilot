import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import lockfile from 'proper-lockfile';
import { isRuntimeBuild, pruneSshRuntimes } from './desktop-ssh-runtime.mjs';

const [build, socketDirectory, mode] = process.argv.slice(2);
if (process.platform === 'win32' || !isRuntimeBuild(build) || !/^\/tmp\/papilot-[a-f0-9]{32}$/.test(socketDirectory) || !['open', 'reconnect'].includes(mode)) {
  throw new Error('Invalid Papilot SSH launch.');
}
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const data = path.join(os.homedir(), '.local/share/papilot-ssh/data');
const descriptor = path.join(data, 'connection.json');
process.umask(0o077);
const tokenHeader = 'x-papilot-ssh-token';

async function readConnection() {
  try {
    const value = JSON.parse(await fs.readFile(descriptor, 'utf8'));
    if (Number.isInteger(value.port) && value.port > 0 && value.port < 65536 && /^[a-f0-9]{64}$/.test(value.token)
      && /^[a-f0-9-]{36}$/.test(value.instance) && isRuntimeBuild(value.build)) return value;
  } catch { /* server has not published its connection yet */ }
}

function request(connection, action) {
  return new Promise(resolve => {
    const method = action === 'replace' ? 'POST' : 'GET', url = action === 'replace' ? '/api/ssh/replace' : '/api/health';
    const headers = { [tokenHeader]: connection.token, ...(action ? { 'x-papilot-ssh-control': action } : {}) };
    const req = http.request({ host: '127.0.0.1', port: connection.port, path: url, method, agent: false, headers }, res => {
      let text = '';
      res.setEncoding('utf8').on('data', chunk => { text = (text + chunk).slice(-4096); });
      res.on('error', () => resolve(null));
      res.on('end', () => {
        try { resolve(res.statusCode === 200 ? JSON.parse(text) : null); } catch { resolve(null); }
      });
    });
    req.setTimeout(1500, () => req.destroy());
    req.on('error', () => resolve(null));
    req.end();
  });
}

async function health(connection, action) {
  const reply = await request(connection, action);
  return reply?.name === 'Papilot' && reply.desktopInstance === connection.instance ? reply : null;
}

async function launch() {
  const release = await lockfile.lock(data, { retries: { retries: 60, minTimeout: 1000, maxTimeout: 1000 }, stale: 15000 });
  try {
    const identity = path.join(data, 'workspace-id');
    let workspace;
    try { workspace = (await fs.readFile(identity, 'utf8')).trim(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!workspace) { workspace = randomUUID(); await fs.writeFile(identity, workspace, { mode: 0o600 }); }
    const previous = await readConnection();
    const installed = await fs.access(path.join(root, 'ready.json')).then(() => true, () => false);
    if (previous && await health(previous)) {
      if (previous.build === build || mode === 'reconnect' || !installed) return { ...previous, workspace };
      const stopped = await request(previous, 'replace');
      if (!stopped?.ok) return { ...previous, workspace };
      const deadline = Date.now() + 20000;
      // The backend removes the descriptor only after closing its SQLite store.
      while (await readConnection()) {
        if (Date.now() >= deadline) throw new Error('The previous Papilot server has not shut down. Retry once it has stopped.');
        await delay(150);
      }
    }
    const log = await fs.open(path.join(data, 'backend.log'), 'a', 0o600);
    const instance = randomUUID(), token = randomBytes(32).toString('hex');
    const env = { ...process.env, NODE_ENV: 'production', PAPILOT_DESKTOP: '1', PAPILOT_DESKTOP_PACKAGE_UPDATES: '1', PAPILOT_DESKTOP_INSTANCE: instance,
      PAPILOT_DATA: data, PAPILOT_PORT: '0', PAPILOT_PUBLIC_ORIGIN: '', PAPILOT_TAILSCALE_LOGIN: '', PAPILOT_SSH_TOKEN: token, PAPILOT_SSH_BUILD: build };
    for (const key of ['NODE_OPTIONS', 'NODE_PATH', 'PAPILOT_SINGLE_PAPER', 'PAPILOT_UPDATE_PROBE', 'PAPILOT_WORKTREES', 'PAPILOT_REVIEW_ENGINE', 'PAPILOT_TEX_POOL']) delete env[key];
    let exited = false;
    let failure;
    let child;
    try {
      child = spawn(process.execPath, ['--import', pathToFileURL(path.join(root, 'node_modules/tsx/dist/loader.mjs')).href, 'src/server/main.ts'],
        { cwd: root, env, detached: true, stdio: ['ignore', log.fd, log.fd] });
      child.once('error', error => { failure = error; exited = true; });
      child.once('exit', () => { exited = true; });
      child.unref();
    } finally { await log.close(); }
    const deadline = Date.now() + 60000;
    while (!exited && Date.now() < deadline) {
      const connection = await readConnection();
      if (connection?.instance === instance && await health(connection)) {
        // The launch lock excludes other backends. Leave newer installations
        // alone because they can finish while this one is starting.
        await pruneSshRuntimes(path.dirname(root), build).catch(error => console.error('Could not clean up old Papilot SSH runtimes:', error));
        return { ...connection, workspace };
      }
      await delay(150);
    }
    if (!exited) {
      child.kill('SIGKILL');
      await new Promise(resolve => child.once('exit', resolve));
    }
    throw new Error(`Papilot could not start on the SSH host. See ${path.join(data, 'backend.log')}.`, { cause: failure });
  } finally { await release(); }
}

await fs.mkdir(data, { recursive: true, mode: 0o700 });
const connection = await launch();
await fs.mkdir(socketDirectory, { mode: 0o700 });
const socketPath = path.join(socketDirectory, 'http.sock');
const sockets = new Set();
const relay = net.createServer(client => {
  const server = net.connect(connection.port, '127.0.0.1');
  sockets.add(client);
  client.on('error', () => server.destroy());
  client.once('close', () => { sockets.delete(client); server.destroy(); });
  server.on('error', () => client.destroy());
  server.once('close', () => client.destroy());
  client.pipe(server).pipe(client);
});
let closing = false, monitor;
async function close() {
  if (closing) return;
  closing = true;
  clearInterval(monitor);
  for (const socket of sockets) socket.destroy();
  relay.close();
  process.stdin.destroy();
  await fs.rm(socketPath, { force: true });
  await fs.rmdir(socketDirectory);
}
try {
  await new Promise((resolve, reject) => { relay.once('error', reject); relay.listen(socketPath, resolve); });
  if (!await health(connection, 'heartbeat')) throw new Error('The Papilot SSH backend stopped during connection.');
  let failures = 0;
  monitor = setInterval(async () => {
    if (await health(connection, 'heartbeat')) failures = 0;
    else if (++failures === 3) await close();
  }, 10000);
  process.stdin.resume();
  process.stdin.on('end', () => void close());
  for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.once(signal, () => void close());
  process.stdout.on('error', () => void close());
  process.stdout.write('\nPAPILOT_SSH_READY:' + JSON.stringify(connection) + '\n');
} catch (error) { await close(); throw error; }
