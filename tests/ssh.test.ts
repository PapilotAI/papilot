import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { readEnvironment, saveEnvironment, validSshHost } from '../desktop/environment.ts';
import { environmentError } from '../desktop/environment-text.ts';
import { sshHosts } from '../desktop/ssh-config.ts';
import { sshArgs, sshBootstrap } from '../desktop/ssh.ts';
import { sshAskpass, SshAuthenticationCancelled } from '../desktop/ssh-auth.ts';
import { pruneSshRuntimes } from '../bin/desktop-ssh-runtime.mjs';
import { DESKTOP_TOKEN, listenLoopback, sshProxy, SSH_TOKEN, verifySshTarget, type SshTarget } from '../desktop/ssh-proxy.ts';

test('papilot translates its SSH summary and preserves the OpenSSH diagnostic verbatim', () => {
  const diagnostic = 'ssh: connect to host lab port 22: Connection reset\nConnection cancelled by remote server';
  const message = `The SSH connection to lab closed.\n${diagnostic}`;
  assert.equal(environmentError(message, 'zh-Hans'), `与 lab 的 SSH 连接已关闭。\n${diagnostic}`);
  assert.equal(environmentError(message, 'en'), message);
  assert.equal(environmentError(diagnostic, 'zh-Hans'), diagnostic);
});

test('SSH destinations, saved environments and config suggestions', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-ssh-config-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ssh = path.join(home, '.ssh');
  fs.mkdirSync(path.join(ssh, 'conf.d'), { recursive: true });
  fs.writeFileSync(path.join(ssh, 'config'), 'Host lab backup # comment\nHost * !excluded\nInclude "conf.d/*.conf"\nMatch host lab\n');
  fs.writeFileSync(path.join(ssh, 'conf.d/one.conf'), 'HOST=jump\nInclude config\n');
  assert.deepEqual(sshHosts(home, ''), ['lab', 'backup', 'jump']);
  saveEnvironment(home, { kind: 'ssh', host: 'alice@lab' });
  assert.deepEqual(readEnvironment(home), { kind: 'ssh', host: 'alice@lab' });
  for (const invalid of ['-G', 'lab\nother', 'lab;hostname', 'alice@', 'lab host']) assert.equal(validSshHost(invalid), false);
  assert.throws(() => sshArgs('-J', 'exit', []));
  const forwarding = '127.0.0.1:40351:/tmp/papilot-test/http.sock';
  const args = sshArgs('lab', 'printf "%s" "$1"', ["one'two"], forwarding, 'config with spaces');
  assert.deepEqual(args.slice(0, 2), ['-F', 'config with spaces']);
  assert.deepEqual(args.slice(-5, -1), ['-L', forwarding, '--', 'lab']);
  assert.doesNotMatch(sshArgs('lab', sshBootstrap, []).at(-1)!, /[\r\n!]/);
  assert.match(args.at(-1)!, /'one'"'"'two'$/);
  assert.ok(args.includes('StrictHostKeyChecking=yes'));
  assert.ok(args.includes('ForwardAgent=no'));
  const interactive = sshArgs('lab', 'exit', [], undefined, undefined, true);
  assert.ok(interactive.includes('BatchMode=no'));
  assert.ok(interactive.every(option => !option.startsWith('StrictHostKeyChecking=')));
});

test('SSH removes older installed runtimes and keeps active and pending setups', async t => {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-ssh-runtime-'));
  t.after(() => fs.rmSync(runtime, { recursive: true, force: true }));
  const old = 'a'.repeat(64), current = 'b'.repeat(64), newer = 'c'.repeat(64), pending = 'd'.repeat(64);
  for (const [build, second] of [[old, 1], [current, 2], [newer, 3]] as const) {
    const directory = path.join(runtime, build);
    fs.mkdirSync(path.join(directory, 'node_modules'), { recursive: true });
    const ready = path.join(directory, 'ready.json');
    fs.writeFileSync(ready, '');
    fs.utimesSync(ready, second, second);
  }
  for (const directory of [pending, '.install.fixture', 'unknown']) fs.mkdirSync(path.join(runtime, directory));
  const link = 'e'.repeat(64);
  fs.symlinkSync(path.join(runtime, old), path.join(runtime, link), 'junction');
  await pruneSshRuntimes(runtime, current);
  assert.deepEqual(fs.readdirSync(runtime).sort(), ['.install.fixture', current, newer, pending, link, 'unknown']);
});

test('SSH reconnect reuses a complete runtime when the requested build was pruned', t => {
  const bash = process.platform === 'win32' ? path.join(process.env.ProgramFiles ?? '', 'Git/bin/bash.exe') : '/bin/bash';
  if (!fs.existsSync(bash)) return t.skip('Bash is required for the SSH bootstrap');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-ssh-reconnect-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ssh = path.join(home, '.local/share/papilot-ssh');
  const pruned = 'a'.repeat(64), older = 'b'.repeat(64), newest = 'c'.repeat(64);
  for (const [build, second] of [[older, 100], [newest, 200]] as const) {
    const runtime = path.join(ssh, 'runtime', build), ready = path.join(runtime, 'ready.json');
    fs.mkdirSync(path.join(runtime, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(runtime, 'bin/desktop-ssh.mjs'), 'console.log(process.argv.slice(2).join(" "));');
    fs.writeFileSync(ready, ''); fs.utimesSync(ready, second, second);
  }
  const env = { ...process.env, HOME: home.replaceAll('\\', '/') };
  const connect = () => {
    const result = spawnSync(bash, ['-c', sshArgs('lab', sshBootstrap, [pruned, '/tmp/fixture', 'reconnect', '', '0']).at(-1)!], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    const [build, , mode] = result.stdout.trim().split(' ');
    assert.equal(mode, 'reconnect');
    return build;
  };
  assert.equal(connect(), newest);
  fs.mkdirSync(path.join(ssh, 'data'));
  fs.writeFileSync(path.join(ssh, 'data/connection.json'), JSON.stringify({ build: older }));
  assert.equal(connect(), older);
});

test('SSH authenticates the expected backend and streams requests to a different port', async t => {
  const token = 'a'.repeat(64), instance = 'test-instance';
  let requests = 0;
  const pdfConnections = new Set<number | undefined>();
  const backend = http.createServer((request, response) => {
    requests++;
    const headers = request.headers;
    if (headers[SSH_TOKEN] !== token || headers.host !== '127.0.0.1:32123') { response.writeHead(403).end(); return; }
    if (request.url === '/api/health') { response.end(JSON.stringify({ name: 'Papilot', desktopInstance: instance })); return; }
    pdfConnections.add(request.socket.remotePort);
    assert.equal(headers[DESKTOP_TOKEN], undefined);
    assert.equal(headers['x-papilot-ssh-control'], undefined);
    assert.equal(headers.origin, 'http://127.0.0.1:32123');
    assert.equal(headers.range, 'bytes=0-3');
    response.writeHead(206, { 'Content-Type': 'application/pdf', 'Content-Range': 'bytes 0-3/8' });
    request.pipe(response);
  });
  const forwardedPort = await listenLoopback(backend, 0);
  t.after(() => { backend.close(); backend.closeAllConnections(); });
  let target: SshTarget | undefined = { forwardedPort, port: 32123, instance, token, workspace: 'fixture' };
  await verifySshTarget(target, AbortSignal.timeout(2000));
  await assert.rejects(verifySshTarget({ ...target, instance: 'anything-else' }, AbortSignal.timeout(2000)), /expected Papilot server/);
  const proxy = await sshProxy(0, () => target);
  t.after(proxy.close);
  const url = proxy.origin + '/paper.pdf';
  assert.equal((await fetch(url)).status, 403);
  const headers = { [DESKTOP_TOKEN]: proxy.key, origin: proxy.origin, range: 'bytes=0-3' };
  assert.equal((await fetch(url, { headers: { ...headers, origin: 'https://other.example' } })).status, 403);
  assert.equal(requests, 2);
  const pdf = await fetch(url, { method: 'POST', headers: { ...headers, [SSH_TOKEN]: 'spoofed', 'x-papilot-ssh-control': 'replace' }, body: 'PDF!' });
  assert.equal(pdf.status, 206);
  assert.equal(pdf.headers.get('content-range'), 'bytes 0-3/8');
  assert.equal(await pdf.text(), 'PDF!');
  assert.equal(await (await fetch(url, { method: 'POST', headers, body: 'next' })).text(), 'next');
  assert.equal(pdfConnections.size, 1, 'PDF requests reuse the forwarded connection');
  target = { ...target };
  assert.equal(await (await fetch(url, { method: 'POST', headers, body: 'again' })).text(), 'again');
  assert.equal(pdfConnections.size, 2, 'a new tunnel opens its own connection');
  target = undefined;
  const unavailable = await fetch(url, { headers });
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(await unavailable.text(), 'Reconnecting to the SSH host…');
});

test('Unix askpass starts its interpreter without inherited proxy settings', { skip: process.platform === 'win32' }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-askpass-env-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, 'check.mjs');
  const names = ['NODE_OPTIONS', 'NODE_USE_ENV_PROXY', 'HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'];
  fs.writeFileSync(script, 'console.log(JSON.stringify(process.argv.slice(2).filter(name => name in process.env)))');
  const result = spawnSync('/bin/sh', ['desktop/ssh-askpass.sh', ...names], { encoding: 'utf8',
    env: { ...Object.fromEntries(names.map(name => [name, 'http://127.0.0.1:1'])), NODE_USE_ENV_PROXY: '1', NODE_OPTIONS: '--no-warnings',
      PAPILOT_SSH_ASKPASS_NODE: process.execPath, PAPILOT_SSH_ASKPASS_SCRIPT: script } });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), []);
});

test('SSH askpass authenticates its helper, accepts successive prompts, and aborts on cancel', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'papilot-askpass-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(path.join(directory, process.platform === 'win32' ? 'ssh-askpass.exe' : 'ssh-askpass.sh'), 'fixture');
  const abort = new AbortController();
  const prompts: string[] = [];
  const broker = await sshAskpass(directory, process.execPath, async ({ kind, message }) => {
    prompts.push(kind + ':' + message);
    return kind === 'confirm' ? 'yes' : message === 'Cancel' || kind === 'notice' ? null : 'fixture-input';
  }, abort, () => '');
  t.after(broker.close);
  const url = `http://127.0.0.1:${broker.env.PAPILOT_SSH_ASKPASS_PORT}/prompt`;
  const request = (body: string, hint = '', key = broker.env.PAPILOT_SSH_ASKPASS_KEY) => fetch(url, {
    method: 'POST', headers: { 'X-Papilot-Askpass-Key': key, 'X-Papilot-Askpass-Hint': hint }, body,
  });
  assert.equal((await request('Invalid', '', 'fake')).status, 403);
  assert.equal(await (await request('Fingerprint SHA256:f/oo', 'confirm')).text(), 'yes');
  assert.equal((await request('Touch your security key.', 'none')).status, 200);
  assert.equal(abort.signal.aborted, false, 'Dismissing a presence notice leaves SSH running');
  assert.equal(await (await request('Password:')).text(), 'fixture-input');
  assert.equal(await (await request('Verification code:')).text(), 'fixture-input');
  assert.equal((await request('Cancel')).status, 409);
  assert.ok(abort.signal.reason instanceof SshAuthenticationCancelled);
  assert.deepEqual(prompts, ['confirm:Fingerprint SHA256:f/oo', 'notice:Touch your security key.', 'secret:Password:', 'secret:Verification code:', 'secret:Cancel']);
});
