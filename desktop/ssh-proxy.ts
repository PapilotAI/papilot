import { randomBytes, timingSafeEqual } from 'node:crypto';
import http, { type IncomingHttpHeaders } from 'node:http';
import { type AddressInfo } from 'node:net';

export type SshTarget = { forwardedPort: number; port: number; token: string; instance: string; workspace: string };
export const SSH_TOKEN = 'x-papilot-ssh-token';
export const DESKTOP_TOKEN = 'x-papilot-desktop-connection';

export function verifySshTarget(target: SshTarget, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = http.get({ hostname: '127.0.0.1', port: target.forwardedPort, path: '/api/health', agent: false, signal,
      headers: { host: `127.0.0.1:${target.port}`, [SSH_TOKEN]: target.token } }, response => {
      let payload = '';
      response.setEncoding('utf8').on('data', chunk => {
        payload += chunk;
        if (payload.length > 4096) req.destroy(new Error('Invalid Papilot SSH health response.'));
      });
      response.on('error', reject);
      response.on('end', () => {
        try {
          const health = JSON.parse(payload);
          if (response.statusCode === 200 && health.name === 'Papilot' && health.desktopInstance === target.instance) { resolve(); return; }
        } catch { /* A different listener did not return Papilot health. */ }
        reject(new Error('The SSH tunnel did not reach the expected Papilot server.'));
      });
    });
    req.once('error', reject);
  });
}

export async function listenLoopback(server: ReturnType<typeof http.createServer>, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function endToEnd(headers: IncomingHttpHeaders) {
  const clean = { ...headers };
  for (const key of ['connection', 'proxy-connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade',
    ...(headers.connection?.toLowerCase().split(',').map(value => value.trim()) || [])]) delete clean[key];
  return clean;
}

export async function sshProxy(port: number, target: () => SshTarget | undefined) {
  const key = randomBytes(32).toString('hex'), expected = Buffer.from(key);
  let origin: URL | undefined;
  let lastTarget: SshTarget | undefined;
  const agent = new http.Agent({ keepAlive: true, maxFreeSockets: 4 });
  const proxy = http.createServer((incoming, response) => {
    const provided = Buffer.from(String(incoming.headers[DESKTOP_TOKEN] ?? ''));
    const site = incoming.headers['sec-fetch-site'];
    if (!origin || provided.length !== expected.length || !timingSafeEqual(provided, expected) || incoming.headers.host !== origin.host
      || incoming.headers.origin && incoming.headers.origin !== origin.origin || site === 'cross-site' || site === 'same-site'
      || !incoming.url?.startsWith('/') || incoming.url.startsWith('//')) {
      response.writeHead(403).end(); return;
    }
    const remote = target();
    if (lastTarget !== remote) {
      agent.destroy();
      lastTarget = remote;
    }
    const documentRetry = { 'Content-Type': 'text/plain; charset=utf-8', ...(incoming.headers['sec-fetch-dest'] === 'document' ? { Refresh: '3' } : {}) };
    if (!remote) { response.writeHead(503, { ...documentRetry, 'Retry-After': '2' }).end('Reconnecting to the SSH host…'); return; }

    const headers = endToEnd(incoming.headers);
    for (const name of Object.keys(headers)) {
      if (name === DESKTOP_TOKEN || name === 'x-papilot-ssh-control' || name === 'forwarded' || name.startsWith('x-forwarded-') || name.startsWith('tailscale-')) delete headers[name];
    }
    headers.host = `127.0.0.1:${remote.port}`;
    if (headers.origin) headers.origin = `http://${headers.host}`;
    headers[SSH_TOKEN] = remote.token;
    const upstream = http.request({ hostname: '127.0.0.1', port: remote.forwardedPort, method: incoming.method, path: incoming.url, headers, agent }, result => {
      response.writeHead(result.statusCode ?? 502, endToEnd(result.headers));
      result.on('error', error => response.destroy(error));
      result.pipe(response);
    });
    upstream.on('error', () => {
      if (response.headersSent) response.destroy();
      else response.writeHead(502, documentRetry).end('The SSH connection was interrupted.');
    });
    response.once('close', () => { if (!response.writableFinished || !upstream.writableFinished) upstream.destroy(); });
    incoming.on('error', error => upstream.destroy(error));
    incoming.pipe(upstream);
  });
  const bound = await listenLoopback(proxy, port).catch(error => {
    if (error.code !== 'EADDRINUSE' || !port) throw error;
    return listenLoopback(proxy, 0);
  });
  origin = new URL(`http://127.0.0.1:${bound}`);
  return { origin: origin.origin, key, close: () => { agent.destroy(); proxy.close(); proxy.closeAllConnections(); } };
}
