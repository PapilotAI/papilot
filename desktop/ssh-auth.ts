import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { listenLoopback } from './ssh-proxy.js';

export type SshPrompt = { kind: 'confirm' | 'secret' | 'notice'; message: string; instructions: string };
export type AskSsh = (prompt: SshPrompt, signal: AbortSignal) => Promise<string | null>;
export class SshAuthenticationCancelled extends Error {
  constructor() { super('SSH authentication cancelled.'); }
}

export async function sshAskpass(directory: string, node: string, ask: AskSsh, abort: AbortController, instructions: () => string) {
  const helper = path.join(directory, process.platform === 'win32' ? 'ssh-askpass.exe' : 'ssh-askpass.sh');
  if (!fs.existsSync(helper)) throw new Error('The Papilot SSH authentication helper is missing. Rebuild the desktop app.');
  const key = randomBytes(32).toString('hex'), expected = Buffer.from(key);
  let port: number;
  let queue = Promise.resolve();
  const server = http.createServer((request, response) => {
    const provided = Buffer.from(String(request.headers['x-papilot-askpass-key'] || ''));
    if (request.method !== 'POST' || request.url !== '/prompt' || request.headers.host !== `127.0.0.1:${port}`
      || provided.length !== expected.length || !timingSafeEqual(provided, expected)) { response.writeHead(403).end(); return; }
    let message = '', bytes = 0;
    const promptClosed = new AbortController();
    response.once('close', () => promptClosed.abort());
    request.setEncoding('utf8').on('data', chunk => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 16384) request.destroy();
      else message += chunk;
    });
    request.on('error', () => promptClosed.abort());
    request.on('end', () => {
      const signal = AbortSignal.any([promptClosed.signal, abort.signal]);
      const hint = request.headers['x-papilot-askpass-hint'];
      const kind = hint === 'none' ? 'notice' : hint === 'confirm' || /are you sure you want to continue connecting/i.test(message) ? 'confirm' : 'secret';
      queue = queue.then(async () => {
        if (signal.aborted) return;
        const answer = await ask({ kind, message, instructions: instructions() }, signal);
        if (signal.aborted) return;
        if (kind === 'notice') {
          // OpenSSH uses this hint for touch or presence notifications. Closing
          // the alert acknowledges the notice while the authenticator continues.
          response.writeHead(200, { 'Cache-Control': 'no-store' }).end();
        } else if (answer === null) {
          response.writeHead(409).end();
          abort.abort(new SshAuthenticationCancelled());
        } else if (!/[\r\n\0]/.test(answer) && Buffer.byteLength(answer) <= 4096) {
          response.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' }).end(answer);
        } else response.writeHead(400).end();
      }).catch(() => { if (!response.destroyed) response.writeHead(500).end(); });
    });
  });
  port = await listenLoopback(server, 0);
  return {
    env: { SSH_ASKPASS: helper, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: process.env.DISPLAY || 'papilot',
      PAPILOT_SSH_ASKPASS_NODE: node, PAPILOT_SSH_ASKPASS_SCRIPT: path.join(directory, 'ssh-askpass.mjs'),
      PAPILOT_SSH_ASKPASS_PORT: String(port), PAPILOT_SSH_ASKPASS_KEY: key },
    close: () => { server.close(); server.closeAllConnections(); },
  };
}
