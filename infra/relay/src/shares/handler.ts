import { and, count, eq, isNull, sql } from "drizzle-orm";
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
import { changes, deleteComment, ownComments, participant, putComment } from "./comments.ts";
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
import {
  announcedPdf,
  download,
  ObjectStoreError,
  pdfView,
  storedPdf,
  upload,
  type Objects,
} from "./objects.ts";

export interface Service {
  transaction: Transaction;
  objects: Objects;
  allow: (scope: "ip" | "participant", key: string) => Promise<boolean>;
  asset: (path: string) => Promise<Response>;
}

const summary = (share: Share) => ({
  shareId: share.id,
  title: share.title,
  authorName: share.authorName,
  expiresAt: share.expiresAt.toISOString(),
});

const authorView = Effect.fnUntraced(function* (db: Db, share: Share, now: Date) {
  const participants = yield* db
    .select({
      participantId: people.id,
      displayName: people.displayName,
      lastSeenAt: people.lastSeenAt,
    })
    .from(people)
    .where(eq(people.shareId, share.id))
    .orderBy(people.createdAt, people.id);
  // Grouped rather than correlated: Drizzle leaves a column of the outer
  // table unqualified in a subquery, where it names the comment's own column.
  const counts = yield* db
    .select({ participantId: comments.participantId, n: count() })
    .from(comments)
    .where(and(eq(comments.shareId, share.id), isNull(comments.deletedAt)))
    .groupBy(comments.participantId);
  const written = new Map(counts.map(({ participantId, n }) => [participantId, n]));
  const pdf = storedPdf(share);
  return json({
    ...summary(share),
    status: status(share, now),
    createdAt: share.createdAt.toISOString(),
    pdf: pdf && pdfView(pdf),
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
      if (route === "PUT /pdf") {
        if (lifecycle !== "active") return yield* fail(lifecycle);
        const announced = yield* announcedPdf(shareId, request.headers);
        const stored = storedPdf(share);
        if (!stored) return announced;
        // A share has one PDF. Sending it again changes nothing.
        if (stored.sha256 !== announced.sha256) return yield* fail("upload_conflict");
        return json(pdfView(stored));
      }
      return yield* fail("not_found");
    }),
  );
  return result instanceof Response
    ? result
    : yield* upload(svc.transaction, svc.objects, shareId, result, request.body);
});

const guest = Effect.fnUntraced(function* (svc: Service, request: Request, url: URL) {
  if (!/^(?:GET|POST|PUT|PATCH|DELETE)$/.test(request.method)) return yield* fail("not_found");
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
  // Drain bounded JSON before locking the share, but report validation errors
  // only after checking credentials and lifecycle.
  const body = yield* Effect.exit(
    write && request.method !== "DELETE" ? readBody(request) : Effect.succeed(null),
  );
  const result = yield* svc.transaction((db) =>
    Effect.gen(function* () {
      // Reads take no lock: they see what is committed either way, and a lock
      // that readers share would keep revoke and every write waiting behind them.
      const lookup = db.select().from(shares).where(eq(shares.linkTokenHash, digest));
      const [share] = yield* write ? lookup.for("update") : lookup;
      if (!share || !matches(share.linkTokenHash, digest)) return yield* fail("not_found");
      const now = new Date();
      const lifecycle = status(share, now);
      if (lifecycle !== "active") return yield* fail(lifecycle);
      const shareId = share.id;
      const pdf = storedPdf(share);
      if (route === "GET /share") {
        return json({
          ...summary(share),
          pdf: pdf && { byteSize: pdf.byteSize, pageCount: pdf.pageCount },
        } satisfies typeof C.ShareGuestView.Type);
      }
      if (route === "GET /pdf") return pdf ?? (yield* fail("not_found"));
      if (route === "POST /participants") return yield* participant(db, shareId, yield* body);
      if (!personHash) return yield* fail("not_found");
      const scope = and(eq(people.shareId, shareId), eq(people.tokenHash, personHash));
      const [person] = yield* db.select().from(people).where(scope);
      if (!person || !matches(person.tokenHash, personHash)) return yield* fail("not_found");
      if (route === "PATCH /participants/me")
        return yield* participant(db, shareId, yield* body, person);
      // Reads are not rate limited, so they do not each write a row.
      if (+now - +person.lastSeenAt >= 60_000)
        yield* db.update(people).set({ lastSeenAt: now }).where(scope);
      if (route === "GET /comments") return yield* ownComments(db, person, url.searchParams);
      const comment = /^(PUT|DELETE) \/comments\/([^/]+)$/.exec(route);
      if (!comment) return yield* fail("not_found");
      return yield* comment[1] === "PUT"
        ? putComment(db, person, pdf?.pageCount ?? null, comment[2]!, yield* body)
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
        // A last segment with an extension names a file; anything else is a viewer route.
        const file = /(?:\.|%2e)./i.test(path.slice(path.lastIndexOf("/") + 1));
        if (response.status === 404 && !file) response = await svc.asset("index.html");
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
