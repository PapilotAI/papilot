import { generateKeyPairSync } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import ipaddr from 'ipaddr.js';
import type { ConnectState } from '../../shared.ts';
import {
  computeDpopJwkThumbprint,
  normalizeRelayIssuer,
  sha256Hex,
  signDpopProof,
  type DpopPublicJwk,
} from './crypto.ts';

export const REMOTE_ENV_COOKIE = 'papilot_env';

export interface ActiveRemoteInfo {
  environmentId: string;
  label: string;
}

interface RemoteEnvironmentSession {
  environmentId: string;
  label: string;
  httpBaseUrl: string;
  accessToken: string;
  expiresAtMs: number;
}

interface CachedRelayDpopToken {
  relayUrl: string;
  tokenHash: string;
  accessToken: string;
  expiresAtMs: number;
}

export interface RemoteProxyOptions {
  getRelayUrl: () => string;
  getLocalEnvironmentId: () => string;
  fetcher?: typeof fetch;
}

export function parseRemoteEnvCookie(cookieHeader: string | string[] | undefined): string | null {
  const raw = Array.isArray(cookieHeader) ? cookieHeader.join('; ') : (cookieHeader || '');
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    if (name !== REMOTE_ENV_COOKIE) continue;
    try {
      const value = decodeURIComponent(part.slice(idx + 1).trim()).trim();
      return value || null;
    } catch {
      return null;
    }
  }
  return null;
}

export function formatRemoteEnvCookie(environmentId: string | null): string {
  if (!environmentId) {
    return `${REMOTE_ENV_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
  }
  return `${REMOTE_ENV_COOKIE}=${encodeURIComponent(environmentId)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400`;
}

export function shouldProxyToRemote(pathname: string): boolean {
  if (pathname === '/api/health' || pathname.startsWith('/api/health?')) return false;
  if (pathname === '/api/connect' || pathname.startsWith('/api/connect/')) return false;
  if (pathname === '/api/t3-connect' || pathname.startsWith('/api/t3-connect/')) return false;
  if (pathname === '/api/updates' || pathname.startsWith('/api/updates/')) return false;
  if (pathname === '/oauth' || pathname.startsWith('/oauth/')) return false;
  return pathname.startsWith('/api/') || pathname === '/review' || pathname.startsWith('/review/');
}

const FORWARD_REQUEST_HEADERS = [
  'accept',
  'accept-language',
  'content-type',
  'if-none-match',
  'if-modified-since',
  'range',
  'last-event-id',
  'x-papilot-filename',
  'x-review-token',
] as const;

const FORWARD_RESPONSE_HEADERS = [
  'content-type',
  'content-disposition',
  'content-security-policy',
  'cross-origin-resource-policy',
  'cache-control',
  'etag',
  'last-modified',
  'vary',
  'accept-ranges',
  'content-range',
  'retry-after',
] as const;

// Cloudflare Tunnel enforces a ~100 MiB per-request body limit and the proxy
// buffers the body in memory so a 401 session refresh can retry once.
const MAX_PROXY_REQUEST_BYTES = 95 * 1024 * 1024;

export function normalizeRemoteHttpsBaseUrl(raw: string | undefined): string | null {
  const trimmed = (raw || '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    const host = parsed.hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
    if (!host || host.endsWith('.')) return null;
    const normalizedHost = host.replace(/\.+$/, '');
    if (
      !normalizedHost ||
      normalizedHost === 'localhost' ||
      normalizedHost.endsWith('.localhost') ||
      normalizedHost.endsWith('.local') ||
      normalizedHost.endsWith('.internal')
    ) {
      return null;
    }
    if (ipaddr.isValid(normalizedHost)) {
      if (ipaddr.process(normalizedHost).range() !== 'unicast') return null;
    }
    const normalizedPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${normalizedPath}`;
  } catch {
    return null;
  }
}

async function readRawRequestBody(request: FastifyRequest): Promise<Buffer | undefined> {
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD') return undefined;
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of request.raw) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_PROXY_REQUEST_BYTES) {
      throw Object.assign(new Error('Request body is too large to forward.'), { statusCode: 413 });
    }
    chunks.push(buf);
  }
  if (request.raw.aborted) {
    throw Object.assign(new Error('Request aborted before completion.'), { statusCode: 499 });
  }
  return chunks.length ? Buffer.concat(chunks) : undefined;
}

export class RemoteEnvironmentProxy {
  private readonly getRelayUrl: () => string;
  private readonly getLocalEnvironmentId: () => string;
  private readonly fetcher: typeof fetch;
  private readonly privateKeyPem: string;
  private readonly publicJwk: DpopPublicJwk;
  private readonly thumbprint: string;
  private readonly sessions = new Map<string, RemoteEnvironmentSession>();
  private readonly activeStreams = new Set<AbortController>();
  private readonly connectInFlight = new Map<string, Promise<RemoteEnvironmentSession>>();
  private readonly envGenerations = new Map<string, number>();
  private readonly relayTokenInFlight = new Map<string, Promise<string>>();
  private relayDpopToken: CachedRelayDpopToken | null = null;
  private generation = 0;

  constructor(options: RemoteProxyOptions) {
    this.getRelayUrl = options.getRelayUrl;
    this.getLocalEnvironmentId = options.getLocalEnvironmentId;
    this.fetcher = options.fetcher ?? fetch;
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const rawJwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
    this.publicJwk = {
      kty: 'EC',
      crv: 'P-256',
      x: String(rawJwk.x || ''),
      y: String(rawJwk.y || ''),
    };
    this.thumbprint = computeDpopJwkThumbprint(this.publicJwk);
  }

  getActiveInfo(environmentId: string | null): ActiveRemoteInfo | null {
    if (!environmentId || environmentId === this.getLocalEnvironmentId()) return null;
    const session = this.sessions.get(environmentId);
    return session ? { environmentId: session.environmentId, label: session.label } : null;
  }

  clearSession(environmentId: string) {
    this.envGenerations.set(environmentId, (this.envGenerations.get(environmentId) ?? 0) + 1);
    this.sessions.delete(environmentId);
    this.connectInFlight.delete(environmentId);
  }

  clearAll() {
    this.generation += 1;
    this.sessions.clear();
    this.connectInFlight.clear();
    this.envGenerations.clear();
    this.relayDpopToken = null;
    this.relayTokenInFlight.clear();
    for (const controller of this.activeStreams) {
      try { controller.abort(); } catch { /* ignore */ }
    }
    this.activeStreams.clear();
  }

  private signDpop(method: string, url: string, accessToken?: string): string {
    return signDpopProof({
      privateKeyPem: this.privateKeyPem,
      publicJwk: this.publicJwk,
      method,
      url,
      ...(accessToken ? { accessToken } : {}),
    });
  }

  private async getRelayDpopAccessToken(relayUrl: string, clerkToken: string): Promise<string> {
    const base = normalizeRelayIssuer(relayUrl);
    const tokenHash = sha256Hex(clerkToken);
    if (
      this.relayDpopToken &&
      this.relayDpopToken.relayUrl === base &&
      this.relayDpopToken.tokenHash === tokenHash &&
      this.relayDpopToken.expiresAtMs > Date.now() + 15_000
    ) {
      return this.relayDpopToken.accessToken;
    }
    const flightKey = `${base}:${tokenHash}`;
    const inflight = this.relayTokenInFlight.get(flightKey);
    if (inflight) return inflight;
    const gen = this.generation;
    const task = (async () => {
      const url = `${base}/v1/client/dpop-token`;
      const proof = this.signDpop('POST', url);
      const form = new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        subject_token: clerkToken,
        subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
        requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
        resource: base,
        scope: 'environment:connect environment:status',
        client_id: 't3-web',
      });
      const res = await this.fetcher(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          dpop: proof,
        },
        body: form.toString(),
        redirect: 'manual',
        signal: AbortSignal.timeout(20_000),
      });
      const data = await res.json().catch(() => ({})) as { access_token?: string; expires_in?: number; message?: string; code?: string };
      if (!res.ok || !data.access_token) {
        throw Object.assign(new Error(data.message || data.code || `Could not authorize with Relay (${res.status}).`), {
          statusCode: res.status === 401 ? 401 : 502,
        });
      }
      if (this.generation === gen) {
        this.relayDpopToken = {
          relayUrl: base,
          tokenHash,
          accessToken: data.access_token,
          expiresAtMs: Date.now() + Math.max(30, Number(data.expires_in) || 300) * 1000,
        };
      }
      return data.access_token;
    })();
    this.relayTokenInFlight.set(flightKey, task);
    try {
      return await task;
    } finally {
      if (this.relayTokenInFlight.get(flightKey) === task) this.relayTokenInFlight.delete(flightKey);
    }
  }

  async connect(environmentId: string, clerkToken: string): Promise<ActiveRemoteInfo> {
    const inflight = this.connectInFlight.get(environmentId);
    if (inflight) {
      const existing = await inflight;
      return { environmentId: existing.environmentId, label: existing.label };
    }
    const task = this.establishSession(environmentId, clerkToken);
    this.connectInFlight.set(environmentId, task);
    try {
      const session = await task;
      return { environmentId: session.environmentId, label: session.label };
    } finally {
      if (this.connectInFlight.get(environmentId) === task) {
        this.connectInFlight.delete(environmentId);
      }
    }
  }

  private async establishSession(environmentId: string, clerkToken: string): Promise<RemoteEnvironmentSession> {
    const gen = this.generation;
    const envGen = this.envGenerations.get(environmentId) ?? 0;
    const relayUrl = normalizeRelayIssuer(this.getRelayUrl());
    if (!relayUrl) {
      throw Object.assign(new Error('Papilot Connect relay URL is not configured.'), { statusCode: 400 });
    }
    if (!clerkToken) {
      throw Object.assign(new Error('Sign in to Papilot Connect first.'), { statusCode: 401 });
    }
    // 1. Resolve environment metadata from Relay.
    const envRes = await this.fetcher(`${relayUrl}/v1/environments`, {
      method: 'GET',
      headers: { authorization: `Bearer ${clerkToken}` },
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
    });
    const envBody = await envRes.json().catch(() => ({})) as {
      environments?: Array<{ environmentId: string; label: string; endpoint?: { httpBaseUrl?: string } }>;
      message?: string;
    };
    if (!envRes.ok) {
      throw Object.assign(new Error(envBody.message || `Could not load linked computers (${envRes.status}).`), {
        statusCode: envRes.status === 401 ? 401 : 502,
      });
    }
    const target = (envBody.environments || []).find(item => item.environmentId === environmentId);
    const httpBaseUrl = normalizeRemoteHttpsBaseUrl(target?.endpoint?.httpBaseUrl);
    if (!target || !httpBaseUrl) {
      this.sessions.delete(environmentId);
      throw Object.assign(new Error('That computer is no longer linked to your account.'), { statusCode: 404 });
    }

    // 2. Ask Relay to mint a one-time DPoP-bound bootstrap credential on the remote host.
    const relayAccessToken = await this.getRelayDpopAccessToken(relayUrl, clerkToken);
    const connectUrl = `${relayUrl}/v1/environments/${encodeURIComponent(environmentId)}/connect`;
    const connectProof = this.signDpop('POST', connectUrl, relayAccessToken);
    const connectRes = await this.fetcher(connectUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `DPoP ${relayAccessToken}`,
        dpop: connectProof,
      },
      body: JSON.stringify({ clientProofKeyThumbprint: this.thumbprint }),
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
    });
    const connectData = await connectRes.json().catch(() => ({})) as {
      credential?: string;
      message?: string;
      code?: string;
    };
    if (!connectRes.ok || !connectData.credential) {
      if (connectRes.status === 401) this.relayDpopToken = null;
      if (connectRes.status === 404) this.sessions.delete(environmentId);
      throw Object.assign(
        new Error(connectData.message || `Could not connect to ${target.label}. Check that Papilot is running there.`),
        { statusCode: connectRes.status === 401 ? 401 : connectRes.status === 404 ? 404 : 502 },
      );
    }

    // 3. Exchange the bootstrap credential for a 1-hour DPoP access token on the remote host.
    const oauthUrl = `${httpBaseUrl}/oauth/token`;
    const oauthProof = this.signDpop('POST', oauthUrl);
    const oauthRes = await this.fetcher(oauthUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        dpop: oauthProof,
      },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        subject_token: connectData.credential,
      }).toString(),
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
    });
    const oauthData = await oauthRes.json().catch(() => ({})) as {
      access_token?: string;
      expires_in?: number;
      error?: string;
    };
    if (!oauthRes.ok || !oauthData.access_token) {
      throw Object.assign(
        new Error(oauthData.error || `Could not open session on ${target.label} (${oauthRes.status}).`),
        { statusCode: 502 },
      );
    }

    const session: RemoteEnvironmentSession = {
      environmentId: target.environmentId,
      label: target.label,
      httpBaseUrl,
      accessToken: oauthData.access_token,
      expiresAtMs: Date.now() + Math.max(60, Number(oauthData.expires_in) || 3600) * 1000,
    };
    if (this.generation !== gen || (this.envGenerations.get(environmentId) ?? 0) !== envGen) {
      throw Object.assign(new Error('Sign in to Papilot Connect first.'), { statusCode: 401 });
    }
    this.sessions.set(environmentId, session);
    return session;
  }

  private async ensureSession(
    environmentId: string,
    getClerkToken: () => Promise<string>,
    failedAccessToken?: string,
  ): Promise<RemoteEnvironmentSession> {
    const existing = this.sessions.get(environmentId);
    if (
      existing &&
      existing.expiresAtMs > Date.now() + 30_000 &&
      (!failedAccessToken || existing.accessToken !== failedAccessToken)
    ) {
      return existing;
    }
    const inflight = this.connectInFlight.get(environmentId);
    if (inflight) return inflight;
    const task = (async () => {
      const clerkToken = await getClerkToken();
      return this.establishSession(environmentId, clerkToken);
    })();
    this.connectInFlight.set(environmentId, task);
    try {
      return await task;
    } finally {
      if (this.connectInFlight.get(environmentId) === task) {
        this.connectInFlight.delete(environmentId);
      }
    }
  }

  async forward(
    request: FastifyRequest,
    reply: FastifyReply,
    context: {
      environmentId: string;
      localCsrf: string;
      getLocalConnectState: () => ConnectState;
      getClerkToken: () => Promise<string>;
    },
  ): Promise<void> {
    const pathname = new URL(request.url, 'http://localhost').pathname;
    const method = request.method.toUpperCase();
    const body = await readRawRequestBody(request);

    const doUpstream = async (session: RemoteEnvironmentSession, signal?: AbortSignal): Promise<Response> => {
      const targetUrl = `${session.httpBaseUrl}${request.url}`;
      const headers = new Headers();
      for (const name of FORWARD_REQUEST_HEADERS) {
        // Avoid 304 on /api/state because local Connect status is merged into the payload.
        if (name === 'if-none-match' && method === 'GET' && pathname === '/api/state') continue;
        const value = request.headers[name];
        if (typeof value === 'string' && value) headers.set(name, value);
      }
      headers.set('authorization', `DPoP ${session.accessToken}`);
      headers.set('dpop', this.signDpop(method, targetUrl, session.accessToken));
      return this.fetcher(targetUrl, {
        method,
        headers,
        body: body ? new Uint8Array(body) : undefined,
        redirect: 'manual',
        signal,
      });
    };

    let session: RemoteEnvironmentSession;
    try {
      session = await this.ensureSession(context.environmentId, context.getClerkToken);
    } catch (error) {
      const statusCode = (error as { statusCode?: number })?.statusCode;
      if (statusCode === 404) {
        this.clearSession(context.environmentId);
        reply.header('Set-Cookie', formatRemoteEnvCookie(null));
      }
      const cached = this.sessions.get(context.environmentId);
      const message = error instanceof Error ? error.message : 'Could not reach remote computer.';
      reply.code(502).send({
        error: message,
        remoteEnvironmentOffline: true,
        csrf: context.localCsrf,
        activeRemote: cached ? { environmentId: cached.environmentId, label: cached.label } : { environmentId: context.environmentId, label: '' },
      });
      return;
    }

    // Stream SSE events directly when proxying /api/events.
    if (method === 'GET' && pathname === '/api/events') {
      const controller = new AbortController();
      this.activeStreams.add(controller);
      // In Node 16+, IncomingMessage 'close' fires as soon as the GET request body ends;
      // listen on ServerResponse 'close' so we abort upstream only when the client disconnects.
      reply.raw.once('close', () => controller.abort());
      let upstream: Response;
      const connectTimer = setTimeout(() => controller.abort(), 20_000);
      connectTimer.unref();
      try {
        upstream = await doUpstream(session, controller.signal);
        if (upstream.status === 401) {
          await upstream.body?.cancel().catch(() => undefined);
          session = await this.ensureSession(context.environmentId, context.getClerkToken, session.accessToken);
          upstream = await doUpstream(session, controller.signal);
        }
      } catch (error) {
        clearTimeout(connectTimer);
        this.activeStreams.delete(controller);
        if ((error as { statusCode?: number })?.statusCode === 404) {
          this.clearSession(context.environmentId);
          reply.header('Set-Cookie', formatRemoteEnvCookie(null));
        }
        if (!reply.raw.destroyed) {
          reply.code(502).send({ error: `Could not reach ${session.label}.`, remoteEnvironmentOffline: true, csrf: context.localCsrf });
        }
        return;
      }
      clearTimeout(connectTimer);
      if (!upstream.ok || !upstream.body) {
        await upstream.body?.cancel().catch(() => undefined);
        this.activeStreams.delete(controller);
        if (!reply.raw.destroyed) {
          reply.code(upstream.status || 502).send({ error: `Could not stream events from ${session.label}.` });
        }
        return;
      }
      if (reply.raw.destroyed) {
        await upstream.body.cancel().catch(() => undefined);
        this.activeStreams.delete(controller);
        return;
      }
      let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
      try {
        reply.hijack();
        reply.raw.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        reader = upstream.body.getReader();
        while (!reply.raw.destroyed) {
          const { done, value } = await reader.read();
          if (done || reply.raw.destroyed) break;
          if (value) {
            reply.raw.write(Buffer.from(value));
          }
        }
      } catch {
        /* client disconnected or upstream closed */
      } finally {
        this.activeStreams.delete(controller);
        if (reader) {
          await reader.cancel().catch(() => undefined);
          reader.releaseLock();
        } else {
          await upstream.body.cancel().catch(() => undefined);
        }
        if (!reply.raw.destroyed) reply.raw.end();
      }
      return;
    }

    // Standard HTTP proxy with automatic 1-time 401 token refresh.
    let upstream: Response;
    const reqTimeout = AbortSignal.timeout(60_000);
    try {
      upstream = await doUpstream(session, reqTimeout);
      if (upstream.status === 401) {
        await upstream.body?.cancel().catch(() => undefined);
        session = await this.ensureSession(context.environmentId, context.getClerkToken, session.accessToken);
        upstream = await doUpstream(session, AbortSignal.timeout(60_000));
      }
    } catch (error) {
      const statusCode = (error as { statusCode?: number })?.statusCode;
      if (statusCode === 404) {
        this.clearSession(context.environmentId);
        reply.header('Set-Cookie', formatRemoteEnvCookie(null));
      }
      const message = error instanceof Error ? error.message : `Could not reach ${session.label}.`;
      reply.code(502).send({
        error: message,
        remoteEnvironmentOffline: true,
        csrf: context.localCsrf,
        activeRemote: { environmentId: session.environmentId, label: session.label },
      });
      return;
    }

    // Merge local CSRF + local Connect state into proxied /api/state so settings & mutations stay seamless.
    if (method === 'GET' && pathname === '/api/state') {
      if (upstream.ok) {
        const remoteState = await upstream.json().catch(() => null) as Record<string, unknown> | null;
        if (remoteState && typeof remoteState === 'object' && !Array.isArray(remoteState)) {
          const localConnect = context.getLocalConnectState();
          reply.code(200).send({
            ...remoteState,
            csrf: context.localCsrf,
            connect: {
              ...localConnect,
              activeRemote: {
                environmentId: session.environmentId,
                label: session.label,
              },
            },
          });
          return;
        }
      } else {
        await upstream.body?.cancel().catch(() => undefined);
      }
      // Cloudflare Tunnel returns HTML 502/530 (or non-JSON 5xx) when the remote machine is offline.
      // Always respond with structured JSON + local CSRF so the user can return to this computer.
      reply.code(502).send({
        error: `Could not reach ${session.label}.`,
        remoteEnvironmentOffline: true,
        csrf: context.localCsrf,
        activeRemote: { environmentId: session.environmentId, label: session.label },
      });
      return;
    }

    reply.code(upstream.status);
    for (const name of FORWARD_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value) reply.header(name, value);
    }
    const location = upstream.headers.get('location');
    if (location) {
      // Rewrite same-origin remote redirects to stay on the local host without prefix confusion.
      try {
        const remoteOrigin = new URL(session.httpBaseUrl).origin;
        const resolved = new URL(location, session.httpBaseUrl);
        reply.header(
          'location',
          resolved.origin === remoteOrigin ? `${resolved.pathname}${resolved.search}${resolved.hash}` || '/' : location,
        );
      } catch {
        reply.header('location', location);
      }
    }
    const payload = Buffer.from(await upstream.arrayBuffer());
    reply.send(payload);
  }
}
