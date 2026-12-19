import { and, count, eq, isNull, sql } from "drizzle-orm";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { isSqlError } from "effect/sql/SqlError";
import {
  SHARE_LIMITS as limits,
  SHARE_HEADER_LINK,
  SHARE_HEADER_PARTICIPANT,
} from "../../../../src/share-contract.ts";
import * as C from "../../packages/contracts/src/shares.ts";
import {
  relayShares as shares,
  relayShareSnapshots as snapshots,
  relayShareParticipants as people,
  relayShareComments as comments,
} from "../persistence/schema.ts";
import { revoke } from "./accounts.ts";
import { changes, latest, ownComments, participant, writeComment } from "./comments.ts";
import {
  day,
  decode,
  empty,
  fail,
  Failure,
  hash,
  json,
  matches,
  purgeTime,
  readBody,
  secret,
  status,
  textField,
  urls,
  type Db,
  type Origins,
  type Share,
  type Transaction,
} from "./core.ts";
import {
  findSnapshot,
  ObjectStoreError,
  pdf,
  reservation,
  reserve,
  upload,
  type Objects,
} from "./objects.ts";

export interface Service extends Origins {
  transaction: Transaction;
  objects: Objects;
  allow: (scope: "ip" | "participant", key: string) => Promise<boolean>;
  asset: (path: string) => Promise<Response>;
}

function summary(share: Share, now: Date) {
  return {
    shareId: share.id,
    title: share.title,
    status: status(share, now),
    expiresAt: share.expiresAt.toISOString(),
    authorName: share.authorName,
    acceptingComments: share.acceptingComments,
  };
}

const authorView = Effect.fnUntraced(function* (db: Db, share: Share, now: Date) {
  const versions = yield* db
    .select()
    .from(snapshots)
    .where(eq(snapshots.shareId, share.id))
    .orderBy(snapshots.version);
  const participants = yield* db
    .select({
      participantId: people.id,
      displayName: people.displayName,
      lastSeenAt: people.lastSeenAt,
    })
    .from(people)
    .where(eq(people.shareId, share.id))
    .orderBy(people.createdAt);
  // Grouped rather than correlated: Drizzle leaves a column of the outer
  // table unqualified in a subquery, where it names the comment's own column.
  const counts = yield* db
    .select({ participantId: comments.participantId, n: count() })
    .from(comments)
    .where(and(eq(comments.shareId, share.id), isNull(comments.deletedAt)))
    .groupBy(comments.participantId);
  const written = new Map(counts.map(({ participantId, n }) => [participantId, n]));
  return json({
    ...summary(share, now),
    createdAt: share.createdAt.toISOString(),
    snapshots: versions.map((row) => ({
      ...reservation(row),
      byteSize: row.byteSize,
      sha256: row.sha256,
      pageCount: row.pageCount,
      createdAt: row.createdAt.toISOString(),
    })),
    participants: participants.map((p) => ({
      ...p,
      lastSeenAt: p.lastSeenAt.toISOString(),
      commentCount: written.get(p.participantId) ?? 0,
    })),
  } satisfies typeof C.ShareAuthorView.Type);
});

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
  // Drain bounded JSON before locking the share, but report validation errors
  // only after checking credentials and lifecycle.
  const body = yield* Effect.exit(
    route === "PATCH " || route === "POST /snapshots" ? readBody(request) : Effect.succeed(null),
  );
  const result = yield* svc.transaction((db) =>
    Effect.gen(function* () {
      const read = request.method === "GET";
      if (read) yield* db.execute(sql`set transaction isolation level repeatable read`);
      const where = eq(shares.id, shareId);
      const lookup = db.select().from(shares).where(where);
      const [share] = yield* read ? lookup : lookup.for("update");
      const now = new Date();
      if (!share || !matches(share.authorKeyHash, digest) || share.purgeAfter <= now)
        return yield* fail("not_found");
      if (route === "GET ") return yield* authorView(db, share, now);
      if (route === "GET /changes") return yield* changes(db, shareId, url.searchParams);
      const lifecycle = status(share, now);
      if (lifecycle !== "active") return yield* fail(lifecycle);
      if (route === "PATCH ") {
        const patch = yield* decode(C.ShareAuthorPatch, yield* body);
        if (patch.title !== undefined) yield* textField(patch.title, limits.titleChars);
        if (patch.authorName != null) yield* textField(patch.authorName, limits.authorNameChars);
        const { expiresAt: date, ...fields } = patch;
        const expiresAt = date === undefined ? share.expiresAt : new Date(date);
        if (
          date !== undefined &&
          (!/^\d{4}-\d\d-\d\dT/.test(date) ||
            !Number.isFinite(+expiresAt) ||
            +expiresAt < +share.createdAt + limits.expiresInDays.min * day ||
            expiresAt <= now ||
            +expiresAt > +now + limits.expiresInDays.max * day)
        )
          return yield* fail("invalid_request");
        const [updated] = yield* db
          .update(shares)
          .set({
            ...fields,
            expiresAt,
            purgeAfter: purgeTime(expiresAt),
            updatedAt: now,
          })
          .where(where)
          .returning();
        return yield* authorView(db, updated!, now);
      }
      if (route === "POST /rotate-link") {
        const token = secret(16);
        yield* db
          .update(shares)
          .set({ linkTokenHash: yield* hash(token), updatedAt: now })
          .where(where);
        return json(urls(svc, token));
      }
      if (route === "POST /revoke") {
        yield* revoke(db, share, now);
        return empty();
      }
      if (route === "POST /snapshots") return yield* reserve(db, shareId, yield* body);
      const snapshot = /^PUT \/snapshots\/([^/]+)\/pdf$/.exec(route);
      if (snapshot) return yield* findSnapshot(db, shareId, snapshot[1]!);
      return yield* fail("not_found");
    }),
  );
  return result instanceof Response
    ? result
    : yield* upload(svc.transaction, svc.objects, result, request);
});

const guest = Effect.fnUntraced(function* (svc: Service, request: Request, url: URL) {
  const token = request.headers.get(SHARE_HEADER_LINK);
  if (!token || !/^[\w-]{22}$/.test(token)) return yield* fail("not_found");
  const digest = yield* hash(token);
  const write = request.method !== "GET";
  const route = request.method + " " + url.pathname.slice("/api/s".length);
  const participantToken = request.headers.get(SHARE_HEADER_PARTICIPANT);
  const personHash =
    participantToken && /^[\w-]{43}$/.test(participantToken) ? yield* hash(participantToken) : null;
  if (write) {
    const ip = request.headers.get("cf-connecting-ip") ?? "loopback";
    if (!(yield* Effect.promise(() => svc.allow("ip", ip)))) return yield* fail("rate_limited");
    if (
      route !== "POST /participants" &&
      personHash &&
      !(yield* Effect.promise(() => svc.allow("participant", personHash)))
    )
      return yield* fail("rate_limited");
  }
  const body = yield* Effect.exit(
    write && request.method !== "DELETE" ? readBody(request) : Effect.succeed(null),
  );
  const result = yield* svc.transaction((db) =>
    Effect.gen(function* () {
      const [share] = yield* db
        .select()
        .from(shares)
        .where(eq(shares.linkTokenHash, digest))
        .for(write ? "update" : "share");
      if (!share || !matches(share.linkTokenHash, digest)) return yield* fail("not_found");
      const now = new Date();
      const lifecycle = status(share, now);
      if (lifecycle !== "active") return yield* fail(lifecycle);
      const shareId = share.id;
      if (route === "GET /share") {
        const row = yield* latest(db, shareId);
        return json({
          ...summary(share, now),
          snapshot: row
            ? {
                snapshotId: row.id,
                version: row.version,
                pageCount: row.pageCount,
                byteSize: row.byteSize,
                createdAt: row.createdAt.toISOString(),
              }
            : null,
        } satisfies typeof C.ShareGuestView.Type);
      }
      const snapshot = /^GET \/snapshots\/([^/]+)\/pdf$/.exec(route);
      if (snapshot) return yield* findSnapshot(db, shareId, snapshot[1]!);
      if (route === "POST /participants") {
        if (!share.acceptingComments) return yield* fail("closed");
        return yield* participant(db, shareId, yield* body);
      }
      if (!personHash) return yield* fail("not_found");
      const scope = and(eq(people.shareId, shareId), eq(people.tokenHash, personHash));
      const [person] = yield* db.select().from(people).where(scope);
      if (!person || !matches(person.tokenHash, personHash)) return yield* fail("not_found");
      if (write && !share.acceptingComments) return yield* fail("closed");
      if (route === "PATCH /participants/me")
        return yield* participant(db, shareId, yield* body, person);
      yield* db.update(people).set({ lastSeenAt: now }).where(scope);
      if (route === "GET /comments") return yield* ownComments(db, person, url.searchParams);
      const comment = /^(PUT|DELETE) \/comments\/([^/]+)$/.exec(route);
      if (comment)
        return yield* writeComment(
          db,
          person,
          comment[2]!,
          yield* body,
          request.method === "DELETE" ? url.searchParams : null,
        );
      return yield* fail("not_found");
    }),
  );
  return result instanceof Response ? result : yield* pdf(svc.objects, result);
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

const dispatch = Effect.fnUntraced(function* (svc: Service, request: Request) {
  const url = new URL(request.url);
  if (url.pathname.startsWith("/api/s/")) return yield* guest(svc, request, url);
  const match = /^\/api\/author\/shares\/([^/]+)(\/.*)?$/.exec(url.pathname);
  if (match) return yield* author(svc, request, url, match[1]!, match[2] ?? "");
  if (request.method === "GET" || request.method === "HEAD") {
    if (url.pathname === "/" || url.pathname === "/s")
      return new Response(null, { status: 302, headers: { location: "/s/" } });
    if (url.pathname.startsWith("/s/")) {
      return yield* Effect.promise(async () => {
        const path = url.pathname.slice(3) || "index.html";
        let response = await svc.asset(path);
        if (response.status === 404 && !/(?:\.|%2e)[^/]+$/i.test(path))
          response = await svc.asset("index.html");
        return request.method === "HEAD" ? new Response(null, response) : response;
      });
    }
  }
  return yield* fail("not_found");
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
    Effect.map((response) => secure(response, !new URL(request.url).pathname.startsWith("/s/"))),
  );
