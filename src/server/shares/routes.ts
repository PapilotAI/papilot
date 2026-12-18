// Local workspace routes for share links. They hold the author key and the
// links, so they answer only the local workspace: never a Connect tunnel, and
// never forwarded to a remote computer (connect/routes.ts rejects them first).
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ROOT } from '../paths.ts';
import type { ConnectService } from '../connect/service.ts';
import type { Store } from '../store.ts';
import { loopbackOrigin, SHARE_DEV_BEARER } from './client.ts';
import type { RelayCredentials, ShareService } from './service.ts';

const SHARE_PATH = /^\/api\/projects\/[^/]+\/shares(?:\/|$)/;

/** Whether a decoded path, or a matched route pattern, is a share route. */
export function isShareRoute(pathname: string | undefined) {
  return Boolean(pathname && SHARE_PATH.test(pathname));
}

/** The development share server, when one is set and Papilot runs from a checkout. */
export function shareDevelopmentUrl(env: NodeJS.ProcessEnv = process.env, root = ROOT): string | null {
  const packaged = Boolean(env.PAPILOT_DESKTOP_BUNDLE) || root.split(/[\\/]/).includes('node_modules');
  return packaged ? null : loopbackOrigin(env.PAPILOT_SHARE_DEV_URL);
}

interface Options {
  service: ShareService;
  store: Store;
  connect?: ConnectService;
  development: string | null;
  /** The local workspace on this computer, not a tunnel or a Tailscale visitor. */
  isLocal: (request: FastifyRequest) => boolean;
  config: object;
}

type Params = { id: string; shareId: string; annotationId: string };
type Body = Record<string, unknown> | undefined;

export function registerShareRoutes(app: FastifyInstance, { service, store, connect, development, isLocal, config }: Options) {
  const local = (request: FastifyRequest, reply: FastifyReply) => {
    if (!isLocal(request)) throw Object.assign(new Error('Share links can only be managed in Papilot on this computer.'), { statusCode: 403 });
    store.project((request.params as Params).id);
    reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');
  };
  const available = () => Boolean(development) || Boolean(connect?.sessionBootstrapStatus().enabled && connect.sessionBootstrapStatus().relayUrl);

  // Connect credentials as settings sync takes them: a browser Clerk token,
  // or the desktop's own OAuth session when the page asks for it.
  async function credentials(body: Body): Promise<RelayCredentials> {
    if (development) return { relayUrl: development, bearer: SHARE_DEV_BEARER, userId: null, development: true };
    const status = connect?.sessionBootstrapStatus();
    if (!connect || !status?.enabled || !status.relayUrl) throw Object.assign(new Error('Papilot Connect is not available on this computer.'), { statusCode: 400 });
    const expectedUserId = typeof body?.expectedUserId === 'string' ? body.expectedUserId.trim() : '';
    let clerkToken = typeof body?.clerkToken === 'string' ? body.clerkToken.trim() : '';
    connect.assertTokenMatchesActiveSession(clerkToken || undefined, expectedUserId || undefined);
    if (!clerkToken && body?.includeOAuth === true && connect.oauth.hasSession()) {
      clerkToken = await connect.oauth.getAccessToken();
      connect.assertTokenMatchesActiveSession(clerkToken, expectedUserId || undefined);
    }
    if (!clerkToken) throw Object.assign(new Error('Sign in to Papilot Connect to share for review.'), { statusCode: 401 });
    return { relayUrl: status.relayUrl, bearer: clerkToken, userId: expectedUserId || connect.oauth.getSession().user?.id || null, development: false };
  }

  app.get<{ Params: Params }>('/api/projects/:id/shares', config, async (request, reply) => {
    local(request, reply);
    return service.list(request.params.id, { available: available(), development: Boolean(development) });
  });
  app.post<{ Params: Params; Body: Body }>('/api/projects/:id/shares', config, async (request, reply) => {
    local(request, reply);
    const body = request.body || {};
    return service.create(request.params.id, { document: body.document, buildKey: body.buildKey, title: body.title, expiresInDays: body.expiresInDays, authorName: body.authorName }, await credentials(body));
  });
  // Every share of the paper that still pulls: on open, focus and every minute while shown.
  app.post<{ Params: Params }>('/api/projects/:id/shares/sync', config, async (request, reply) => {
    local(request, reply);
    return service.syncAll(request.params.id);
  });
  app.post<{ Params: Params; Body: Body }>('/api/projects/:id/shares/deferred/:annotationId', config, async (request, reply) => {
    local(request, reply);
    try {
      service.resolveDeferred(request.params.id, request.params.annotationId, request.body || {});
    } catch (error) {
      // A decision about a change that moved on comes back with the changes as they are now.
      const { message, code } = error as Error & { code?: string };
      if (code === 'share_decision_stale') return reply.code(409).send({ error: message, code, deferred: service.deferred(request.params.id) });
      throw error;
    }
    return { ok: true };
  });
  app.post<{ Params: Params; Body: Body }>('/api/projects/:id/shares/:shareId/publish', config, async (request, reply) => {
    local(request, reply);
    return service.publish(request.params.id, request.params.shareId, { document: request.body?.document, buildKey: request.body?.buildKey });
  });
  app.post<{ Params: Params }>('/api/projects/:id/shares/:shareId/sync', config, async (request, reply) => {
    local(request, reply);
    return service.sync(request.params.id, request.params.shareId);
  });
  app.patch<{ Params: Params; Body: Body }>('/api/projects/:id/shares/:shareId', config, async (request, reply) => {
    local(request, reply);
    return service.patch(request.params.id, request.params.shareId, request.body || {});
  });
  app.post<{ Params: Params }>('/api/projects/:id/shares/:shareId/rotate-link', config, async (request, reply) => {
    local(request, reply);
    return service.rotate(request.params.id, request.params.shareId);
  });
  app.post<{ Params: Params }>('/api/projects/:id/shares/:shareId/revoke', config, async (request, reply) => {
    local(request, reply);
    return service.revoke(request.params.id, request.params.shareId);
  });
}
