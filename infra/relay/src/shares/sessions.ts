import { eq, lte } from "drizzle-orm";
import * as Effect from "effect/Effect";
import { SHARE_HEADER_ACCOUNT, SHARE_LIMITS as limits } from "../../../../src/share-contract.ts";
import * as C from "../../packages/contracts/src/shares.ts";
import { relayShareSessions as sessions } from "../persistence/schema.ts";
import {
  day,
  decode,
  empty,
  fail,
  hash,
  json,
  matches,
  readBody,
  secret,
  type Db,
} from "./core.ts";
import type { Service } from "./handler.ts";

export type Session = typeof sessions.$inferSelect;

/** The hash of the session token a request carries, or null without a well-formed one. */
export const sessionHash = (headers: Headers) => {
  const token = headers.get(SHARE_HEADER_ACCOUNT);
  return token && /^[\w-]{43}$/.test(token) ? hash(token) : Effect.succeed(null);
};

/** The session a token hash names, unless it has expired. */
export const findSession = Effect.fnUntraced(function* (db: Db, digest: string, now: Date) {
  const [session] = yield* db.select().from(sessions).where(eq(sessions.tokenHash, digest));
  return session && matches(session.tokenHash, digest) && session.expiresAt > now ? session : null;
});

export const deleteExpiredSessions = (db: Db, now: Date) =>
  db.delete(sessions).where(lte(sessions.expiresAt, now));
export const deleteAccountSessions = (db: Db, userId: string) =>
  db.delete(sessions).where(eq(sessions.userId, userId));

/** `/api/account…`: signing in and out. These routes take no link token and open no share. */
export const account = Effect.fnUntraced(function* (svc: Service, request: Request, url: URL) {
  const route = request.method + " " + url.pathname.slice("/api/account".length);
  const provider = svc.account;
  if (route === "GET ") {
    const digest = provider ? yield* sessionHash(request.headers) : null;
    const session = digest
      ? yield* svc.transaction((db) => findSession(db, digest, new Date()))
      : null;
    return json({
      signIn: provider?.signIn ?? null,
      account: session && { name: session.name, email: session.email },
    } satisfies typeof C.ShareAccountView.Type);
  }
  const allowed = Effect.promise(() =>
    svc.allow("ip", request.headers.get("cf-connecting-ip") ?? "loopback"),
  );
  if (route === "DELETE /session") {
    if (!(yield* allowed)) return yield* fail("rate_limited");
    const digest = yield* sessionHash(request.headers);
    if (digest)
      yield* svc.transaction((db) =>
        Effect.gen(function* () {
          yield* db.delete(sessions).where(eq(sessions.tokenHash, digest));
        }),
      );
    return empty();
  }
  if (route !== "POST /session" || !provider) return yield* fail("not_found");
  if (!(yield* allowed)) return yield* fail("rate_limited");
  const { code, verifier } = yield* decode(C.ShareSessionCreateRequest, yield* readBody(request));
  if (!/^[^\s\p{Cc}]{1,2048}$/u.test(code) || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier))
    return yield* fail("invalid_request");
  const identity = yield* Effect.promise(() => provider.exchange(code, verifier));
  if (!identity) return yield* fail("sign_in_failed");
  const sessionToken = secret();
  const tokenHash = yield* hash(sessionToken);
  const createdAt = new Date();
  const { userId, name, email } = identity;
  yield* svc.transaction((db) =>
    Effect.gen(function* () {
      yield* db.insert(sessions).values({
        tokenHash,
        userId,
        name,
        email,
        createdAt,
        expiresAt: new Date(+createdAt + limits.sessionDays * day),
      });
    }),
  );
  return json(
    { sessionToken, account: { name, email } } satisfies typeof C.ShareSessionCreateResponse.Type,
    201,
  );
});
