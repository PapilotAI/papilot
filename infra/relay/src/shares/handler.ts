import { and, count, eq, isNotNull, sql } from "drizzle-orm";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { isSqlError } from "effect/sql/SqlError";
import { SHARE_HEADER_LINK, SHARE_HEADER_PARTICIPANT } from "../../../../src/share-contract.ts";
import type * as C from "../../packages/contracts/src/shares.ts";
import {
  relayShares as shares,
  relayShareParticipants as people,
  relayShareComments as comments,
} from "../persistence/schema.ts";
import { revoke } from "./accounts.ts";
import {
  accountParticipant,
  changes,
  claim,
  deleteComment,
  guestParticipant,
  join,
  noComments,
  ownComments,
  putComment,
  putPlacements,
  rename,
  send,
} from "./comments.ts";
import {
  empty,
  fail,
  Failure,
  hash,
  json,
  matches,
  readBody,
  status,
  type Db,
  type Share,
  type Transaction,
} from "./core.ts";
import type { Exchange } from "./identity.ts";
import {
  announcedPdf,
  beginUpload,
  download,
  guestVersionView,
  ObjectStoreError,
  upload,
  versionNumber,
  versionOf,
  versionsOf,
  versionView,
  type Objects,
} from "./objects.ts";
import { account, findSession, sessionHash } from "./sessions.ts";

export interface Service {
  transaction: Transaction;
  objects: Objects;
  allow: (scope: "ip" | "participant", key: string) => Promise<boolean>;
  asset: (path: string) => Promise<Response>;
  /** Reviewer sign-in: where the viewer sends the reviewer, and what turns the code they return with into an identity. Null where the deployment offers none. */
  account: { signIn: typeof C.ShareSignIn.Type; exchange: Exchange } | null;
}

const summary = (share: Share) => ({
  shareId: share.id,
  title: share.title,
  authorName: share.authorName,
  expiresAt: share.expiresAt.toISOString(),
});

// What the author reads is what reviewers have sent, and nothing that says when they were at
// work: no reviewer before their first send, no comment before it is sent or after its deletion
// is, and no time of a reviewer's.
const authorView = Effect.fnUntraced(function* (db: Db, share: Share, now: Date) {
  const participants = yield* db
    .select({
      participantId: people.id,
      displayName: people.displayName,
      email: people.accountEmail,
    })
    .from(people)
    .where(and(eq(people.shareId, share.id), isNotNull(people.seq)))
    // By id, which is random: an order that does not say who opened the link first.
    .orderBy(people.id);
  // Grouped rather than correlated: Drizzle leaves a column of the outer
  // table unqualified in a subquery, where it names the comment's own column.
  const counts = yield* db
    .select({ participantId: comments.participantId, n: count() })
    .from(comments)
    .where(
      and(eq(comments.shareId, share.id), isNotNull(comments.seq), eq(comments.sentDeleted, false)),
    )
    .groupBy(comments.participantId);
  const sent = new Map(counts.map(({ participantId, n }) => [participantId, n]));
  return json({
    ...summary(share),
    status: status(share, now),
    createdAt: share.createdAt.toISOString(),
    versions: (yield* versionsOf(db, share.id)).map(versionView),
    participants: participants.map((p) => ({ ...p, commentCount: sent.get(p.participantId) ?? 0 })),
  } satisfies typeof C.ShareAuthorView.Type);
});

// A placements request may carry the most its limits allow: every placement with every rect.
const placementsBodyBytes = 1024 * 1024;

const author = Effect.fnUntraced(function* (
  svc: Service,
  request: Request,
  url: URL,
  shareId: string,
  path: string,
) {
  const token = /^Bearer ([\w-]{43})$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token) return yield* fail("not_found");
  const digest = yield* hash(token);
  const route = request.method + " " + path;
  const ofVersion = /^PUT \/versions\/(\d+)\/(pdf|placements)$/.exec(route);
  // Drain bounded JSON before locking the share, but report validation errors
  // only after checking the key and lifecycle.
  const body = yield* Effect.exit(
    ofVersion?.[2] === "placements"
      ? readBody(request, placementsBodyBytes)
      : Effect.succeed(null),
  );
  const result = yield* svc.transaction((db) =>
    Effect.gen(function* () {
      const read = request.method === "GET";
      if (read) yield* db.execute(sql`set transaction isolation level repeatable read`);
      // The key is part of the lookup, so a wrong key finds no row and waits for no lock.
      const lookup = db
        .select()
        .from(shares)
        .where(and(eq(shares.id, shareId), eq(shares.authorKeyHash, digest)));
      const [share] = yield* read ? lookup : lookup.for("update");
      const now = new Date();
      if (!share || !matches(share.authorKeyHash, digest) || share.purgeAfter <= now)
        return yield* fail("not_found");
      if (route === "GET ") return yield* authorView(db, share, now);
      if (route === "GET /changes") return yield* changes(db, shareId, url.searchParams);
      const lifecycle = status(share, now);
      if (route === "POST /revoke") {
        if (lifecycle === "active") yield* revoke(db, share, now);
        return empty();
      }
      if (!ofVersion) return yield* fail("not_found");
      // An ended share takes no new version and no placement: no reviewer can open it.
      if (lifecycle !== "active") return yield* fail(lifecycle);
      const version = yield* versionNumber(ofVersion[1]!);
      if (ofVersion[2] === "pdf")
        return yield* beginUpload(
          db,
          share,
          yield* announcedPdf(shareId, version, request.headers),
        );
      return yield* putPlacements(
        db,
        shareId,
        yield* versionOf(db, shareId, version),
        yield* body,
      );
    }),
  );
  return result instanceof Response
    ? result
    : yield* upload(svc.transaction, svc.objects, result, request.body);
});

// The routes that act as a participant, with the comment writes. Only these read the account session.
const participantRoutes = new Set([
  "POST /participants",
  "POST /participants/claim",
  "PATCH /participants/me",
  "GET /comments",
  "POST /send",
]);

const guest = Effect.fnUntraced(function* (svc: Service, request: Request, url: URL) {
  if (!/^(?:GET|POST|PUT|PATCH|DELETE)$/.test(request.method)) return yield* fail("not_found");
  const token = request.headers.get(SHARE_HEADER_LINK);
  if (!token || !/^[\w-]{22}$/.test(token)) return yield* fail("not_found");
  const digest = yield* hash(token);
  const write = request.method !== "GET";
  const route = request.method + " " + url.pathname.slice("/api/s".length);
  const comment = /^(PUT|DELETE) \/comments\/([^/]+)$/.exec(route);
  const asParticipant = comment !== null || participantRoutes.has(route);
  const participantToken = request.headers.get(SHARE_HEADER_PARTICIPANT);
  const personHash =
    participantToken && /^[\w-]{43}$/.test(participantToken) ? yield* hash(participantToken) : null;
  const sessionDigest = asParticipant ? yield* sessionHash(request.headers) : null;
  if (write) {
    const ip = request.headers.get("cf-connecting-ip") ?? "loopback";
    if (!(yield* Effect.promise(() => svc.allow("ip", ip)))) return yield* fail("rate_limited");
    // A guest who joins has no participant yet, and a signed-in request counts against its
    // account once the session is read.
    const actor = sessionDigest || route === "POST /participants" ? null : personHash;
    if (actor && !(yield* Effect.promise(() => svc.allow("participant", actor))))
      return yield* fail("rate_limited");
  }
  // Drain bounded JSON before locking the share, but report validation errors
  // only after checking credentials and lifecycle.
  const body = yield* Effect.exit(
    write && request.method !== "DELETE" ? readBody(request) : Effect.succeed(null),
  );
  const result = yield* svc.transaction((db) =>
    Effect.gen(function* () {
      // A session stands for the account's participant. A write holds it, and takes it before
      // the share's row, the order in which deleting the account takes them.
      const session = sessionDigest
        ? yield* findSession(db, sessionDigest, new Date(), write)
        : null;
      // Reads take no lock: they see what is committed either way, and a lock
      // that readers share would keep revoke and every write waiting behind them.
      const lookup = db.select().from(shares).where(eq(shares.linkTokenHash, digest));
      const [share] = yield* write ? lookup.for("update") : lookup;
      if (!share || !matches(share.linkTokenHash, digest)) return yield* fail("not_found");
      const now = new Date();
      const lifecycle = status(share, now);
      if (lifecycle !== "active") return yield* fail(lifecycle);
      const shareId = share.id;
      if (route === "GET /share") {
        return json({
          ...summary(share),
          versions: (yield* versionsOf(db, shareId)).map(guestVersionView),
        } satisfies typeof C.ShareGuestView.Type);
      }
      if (route === "GET /pdf") {
        // The version asked for, or the latest.
        const wanted = url.searchParams.get("version");
        const pdf = yield* versionOf(
          db,
          shareId,
          wanted === null ? undefined : yield* versionNumber(wanted),
        );
        return pdf ?? (yield* fail("not_found"));
      }
      if (!asParticipant) return yield* fail("not_found");
      // The session wins over a participant token. One the service no longer knows is not a
      // guest: the viewer forgets it.
      if (sessionDigest && !session) return yield* fail("signed_out");
      if (session && write) {
        // By account, so that signing in again does not start a new allowance.
        const allowed = yield* Effect.promise(() => svc.allow("participant", session.userId));
        if (!allowed) return yield* fail("rate_limited");
      }
      if (route === "POST /participants") return yield* join(db, shareId, yield* body, session);
      if (route === "POST /participants/claim")
        return session ? yield* claim(db, shareId, session, personHash) : yield* fail("not_found");
      const person = session
        ? yield* accountParticipant(db, shareId, session.userId)
        : personHash && (yield* guestParticipant(db, shareId, personHash));
      if (!person)
        return session && route === "GET /comments"
          ? yield* noComments(url.searchParams)
          : yield* fail("not_found");
      if (route === "PATCH /participants/me") return yield* rename(db, person, yield* body);
      if (route === "GET /comments") return yield* ownComments(db, person, url.searchParams);
      if (route === "POST /send") return yield* send(db, person);
      if (!comment) return yield* fail("not_found");
      return yield* comment[1] === "PUT"
        ? putComment(db, person, comment[2]!, yield* body)
        : deleteComment(db, person, comment[2]!);
    }),
  );
  return result instanceof Response ? result : yield* download(svc.objects, result);
});

const csp =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
export function secure(response: Response, api = true) {
  const headers = new Headers(response.headers);
  for (const key of [...headers.keys()]) {
    if (key.startsWith("access-control-") || key === "set-cookie") headers.delete(key);
  }
  headers.set("referrer-policy", "no-referrer");
  headers.set("x-content-type-options", "nosniff");
  headers.set("cross-origin-opener-policy", "same-origin");
  headers.set("cross-origin-resource-policy", "same-origin");
  if (api) headers.set("cache-control", "private, no-store");
  if (headers.get("content-type")?.startsWith("text/html"))
    headers.set("content-security-policy", csp);
  return new Response(response.body, { status: response.status, headers });
}

const isApi = (url: URL) => url.pathname.startsWith("/api/");

const dispatch = Effect.fnUntraced(function* (svc: Service, request: Request) {
  const url = new URL(request.url);
  if (url.pathname.startsWith("/api/s/")) return yield* guest(svc, request, url);
  if (url.pathname === "/api/account" || url.pathname.startsWith("/api/account/"))
    return yield* account(svc, request, url);
  const match = /^\/api\/author\/shares\/([^/]+)(\/.*)?$/.exec(url.pathname);
  if (match) return yield* author(svc, request, url, match[1]!, match[2] ?? "");
  if (isApi(url) || (request.method !== "GET" && request.method !== "HEAD"))
    return yield* fail("not_found");
  // The viewer is one page, with the link token in its fragment. Any other path names a file.
  const response = yield* Effect.promise(() => svc.asset(url.pathname.slice(1) || "index.html"));
  return request.method === "HEAD" ? new Response(null, response) : response;
});

// Driver messages, query parameters and exception stacks can contain private data.
// Report only known failure categories, never the raw cause or request URL.
function errorType(error: unknown) {
  if (error instanceof ObjectStoreError) return "ObjectStore." + error.operation;
  const sqlError = error instanceof EffectDrizzleQueryError ? error.cause : error;
  if (isSqlError(sqlError)) return "SqlError." + sqlError.reason._tag;
  if (error instanceof EffectDrizzleQueryError) return "EffectDrizzleQueryError";
  if (error instanceof TypeError) return "TypeError";
  return "UnexpectedError";
}

export const handle = (svc: Service, request: Request) =>
  dispatch(svc, request).pipe(
    Effect.catch((error) =>
      error instanceof Failure ? Effect.succeed(error.response()) : Effect.die(error),
    ),
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        const attributes = {
          "http.method": request.method,
          "error.type": cause.reasons
            .map((reason) => (Cause.isDieReason(reason) ? errorType(reason.defect) : reason._tag))
            .join(","),
        };
        yield* Effect.logError("share request failed", attributes);
        yield* Effect.annotateCurrentSpan(attributes);
        return new Response(null, { status: 500 });
      }),
    ),
    Effect.map((response) => secure(response, isApi(new URL(request.url)))),
  );
