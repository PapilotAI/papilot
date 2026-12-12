import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { ConnectService } from './connect/service.ts';
import { parseRemoteEnvCookie, shouldProxyToRemote, validateRemoteProxyRequestUrl } from './connect/remote-proxy.ts';
import { authorize, isConnectTunnelRequest } from './security.ts';

export interface Listener { kind: 'local'; port: number; publicOrigin: string; owner: string }

declare module 'fastify' {
  // Resource metadata holds the paper's request lock while a route runs.
  interface FastifyContextConfig {
    resource?: { project: string; from?: 'body' } | { task: string } | { request: string };
    csrf?: false;
  }
}

export const equals = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

const PUBLIC_CONNECT_TUNNEL_ROUTES = new Set([
  'POST /api/t3-connect/health',
  'POST /api/t3-connect/mint-credential',
  'GET /api/connect/session',
  'POST /api/connect/session',
  'POST /api/connect/logout',
  'POST /oauth/token',
]);

function isPublicTunnelAssetOrShell(method: string, pathname: string, matchedRoute: string | undefined, is404: boolean): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false;
  // Reject percent-encoded characters, traversal segments, backslashes, or double slashes
  // so percent-encoded routes like `/%61pi/state` can never bypass tunnel auth.
  if (pathname.includes('%') || pathname.includes('..') || pathname.includes('\\') || pathname.includes('//')) return false;
  // Never treat a matched API/review/oauth route as a public SPA shell.
  if (!is404 && matchedRoute && matchedRoute !== '/' && matchedRoute !== '/*' && !matchedRoute.startsWith('/assets/')) return false;
  if (pathname === '/' || pathname === '/favicon.png' || pathname === '/apple-touch-icon.png' || pathname === '/manifest.webmanifest') return true;
  if (/^\/assets(?:\/[A-Za-z0-9_-][\w.-]*)+$/.test(pathname)) return true;
  // Allow SPA navigation routes (excluding /api, /review, /oauth, /invite, /sign-in) so the browser can render the Connect sign-in gate.
  if (!/^\/(api|review|oauth|invite|sign-in)(\/|$)/.test(pathname)) return true;
  return false;
}

export function guard(app: FastifyInstance, { listener, csrf, connect }: { listener: Listener; csrf: string; connect?: ConnectService }) {
  app.addHook('onRequest', async (request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff').header('Referrer-Policy', 'same-origin').header('X-Frame-Options', 'SAMEORIGIN').header('Cache-Control', 'no-store');
    const tunnelHost = connect?.tunnelHostname() ?? null;
    const denied = authorize(request.headers, request.raw.socket.remoteAddress, listener.port, listener.publicOrigin, listener.owner, tunnelHost);
    if (denied) return reply.code(403).send({ error: denied });
    // Serve authenticates the owner; Funnel must never expose the workspace.
    if (request.headers['tailscale-funnel-request']) return reply.code(403).send({ error: 'Use your authorized Tailscale account to access Papilot.' });

    const method = request.method.toUpperCase();
    let rawPathname: string;
    try {
      rawPathname = new URL(request.url, 'http://localhost').pathname;
    } catch {
      return reply.code(400).send({ error: 'Invalid request URL.' });
    }
    const matchedRoute = request.routeOptions.url;

    if (connect && tunnelHost && isConnectTunnelRequest(request.headers, request.raw.socket.remoteAddress, tunnelHost)) {
      const publicRouteKey = matchedRoute && !rawPathname.includes('%') ? `${method} ${matchedRoute}` : '';
      if ((publicRouteKey && PUBLIC_CONNECT_TUNNEL_ROUTES.has(publicRouteKey)) || isPublicTunnelAssetOrShell(method, rawPathname, matchedRoute, request.is404)) {
        return;
      }
      const fullUrl = `https://${tunnelHost}${request.url}`;
      const session = connect.authenticateRequest(request.headers, request.method, fullUrl, { requireSecureCookie: true });
      if (!session) {
        if (/^DPoP\s+/i.test(String(request.headers.authorization || ''))) {
          reply.header('WWW-Authenticate', 'DPoP');
        }
        return reply.code(401).send({ error: 'Sign in with Papilot Connect to access this workspace.', connectAuthRequired: true });
      }
      // Browser cookie sessions still enforce CSRF on mutating routes; DPoP sessions are cryptographically bound per request.
      if (session.kind === 'cookie' && !request.is404 && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && request.routeOptions.config.csrf !== false && !equals(String(request.headers['x-papilot-token'] || ''), csrf)) {
        return reply.code(403).send({ error: 'This page has expired. Refresh it and try again.' });
      }
      return;
    }

    // Enforce CSRF on all mutating routes, plus any 404 that the remote proxy will forward
    // to another computer, unless the matched route explicitly opted out with `config: { csrf: false }`
    // AND the raw request path cannot traverse out of that route's prefix.
    const hasRemoteEnvCookie = Boolean(connect && parseRemoteEnvCookie(request.headers.cookie));
    const validatedProxyUrl = hasRemoteEnvCookie ? validateRemoteProxyRequestUrl(request.url) : null;
    if (hasRemoteEnvCookie && validatedProxyUrl && !validatedProxyUrl.ok) {
      return reply.code(400).send({ error: 'Invalid request path.' });
    }
    let decodedPathname = rawPathname;
    try { decodedPathname = decodeURIComponent(rawPathname); } catch { /* keep raw */ }
    const isProxiedApiOrReview = hasRemoteEnvCookie && shouldProxyToRemote(decodedPathname);
    const routeOptedOutCsrf = request.routeOptions.config.csrf === false && (
      !isProxiedApiOrReview ||
      (Boolean(validatedProxyUrl?.ok) && (!matchedRoute?.startsWith('/review/') || decodedPathname.startsWith('/review/')))
    );
    const needsCsrf = (!request.is404 || isProxiedApiOrReview)
      && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)
      && !routeOptedOutCsrf;
    if (needsCsrf && !equals(String(request.headers['x-papilot-token'] || ''), csrf)) {
      return reply.code(403).send({ error: 'This page has expired. Refresh it and try again.' });
    }
  });
}
