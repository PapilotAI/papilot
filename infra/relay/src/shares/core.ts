import { Buffer } from "node:buffer";
import { timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { SqlError } from "effect/sql/SqlError";
import type { RelayDb } from "../db.ts";
import type { relayShares } from "../persistence/schema.ts";
import type * as Contracts from "../../packages/contracts/src/shares.ts";
import { SHARE_LIMITS as limits } from "../../../../src/share-contract.ts";

export type Db = RelayDb["Service"];
export type Transaction = <A, E>(
  run: (db: Db) => Effect.Effect<A, E>,
) => Effect.Effect<A, E | SqlError>;
export const transactionFor =
  (db: Db): Transaction =>
  (run) =>
    db.$client.withTransaction(run(db));
export type Share = typeof relayShares.$inferSelect;
/**
 * One account's shares at a time, where their stored bytes are counted against its quota and where
 * they are deleted. Taken before any share row is locked.
 */
export const lockOwner = (db: Db, owner: string) =>
  db.execute(sql`select pg_advisory_xact_lock(7219, hashtext(${owner}))`);
export const day = 86_400_000;
export const purgeTime = (end: Date) => new Date(+end + limits.retentionDays * day);
export const status = (share: Share, now: Date): "revoked" | "expired" | "active" =>
  share.status === "revoked" ? "revoked" : share.expiresAt <= now ? "expired" : "active";

export function id(prefix: "shr" | "prt" | "cmt") {
  return (
    prefix +
    "_" +
    Array.from(
      crypto.getRandomValues(new Uint8Array(20)),
      (byte) => "abcdefghijklmnopqrstuvwxyz234567"[byte & 31],
    ).join("")
  );
}
export const secret = (size = 32) =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(size))).toString("base64url");
export const hash = (value: string) =>
  Effect.promise(async () =>
    Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))).toString(
      "hex",
    ),
  );
export function matches(stored: string, supplied: string) {
  const a = Buffer.from(stored);
  const b = Buffer.from(supplied);
  return a.length === 64 && b.length === 64 && timingSafeEqual(a, b);
}

type Code = typeof Contracts.ShareErrorCode.Type;
const errors: Record<Code, [number, string]> = {
  not_found: [404, "Share or resource not found."],
  revoked: [410, "This share has been revoked."],
  expired: [410, "This share has expired."],
  invalid_request: [400, "Invalid request."],
  too_large: [413, "The request exceeds a size limit."],
  not_pdf: [400, "The uploaded file is not a PDF."],
  hash_mismatch: [400, "The uploaded bytes do not match their SHA-256 or length."],
  quota_exceeded: [429, "Share quota exceeded."],
  rate_limited: [429, "Too many requests. Please try again later."],
  deleted: [409, "This comment has been deleted."],
  upload_conflict: [409, "This version of the share already has a different PDF."],
  signed_out: [401, "This sign-in has ended. Sign in again."],
  sign_in_failed: [400, "Sign-in failed. Please try again."],
};
export class Failure extends Data.TaggedError("ShareFailure")<{ code: Code }> {
  response() {
    const [status, error] = errors[this.code];
    return json({ error, code: this.code } satisfies typeof Contracts.ShareError.Type, status);
  }
}
export const fail = (code: Code) => Effect.fail(new Failure({ code }));
export const json = (data: unknown, status = 200) =>
  Response.json(data, {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
export const empty = () => new Response(null, { status: 204 });
export const textField = (value: string, max: number, optional = false) =>
  Array.from(value).length > max
    ? fail("too_large")
    : (!optional && !value.trim()) || value.includes("\0") || /[\uD800-\uDFFF]/u.test(value)
      ? fail("invalid_request")
      : Effect.void;

export const readBody = (request: Request, maxBytes: number = limits.jsonBodyBytes) =>
  Effect.tryPromise({
    try: async () => {
      const tooLarge = new Failure({ code: "too_large" });
      if (Number(request.headers.get("content-length")) > maxBytes) throw tooLarge;
      const reader = request.body?.getReader();
      if (!reader) throw new Failure({ code: "invalid_request" });
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > maxBytes) {
          void reader.cancel();
          throw tooLarge;
        }
        chunks.push(chunk.value);
      }
      return JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
      ) as unknown;
    },
    catch: (error) => (error instanceof Failure ? error : new Failure({ code: "invalid_request" })),
  });
export const decode = <A>(schema: Schema.Decoder<A>, body: unknown) =>
  Schema.decodeUnknownEffect(schema)(body, { onExcessProperty: "error" }).pipe(
    Effect.mapError(() => new Failure({ code: "invalid_request" })),
  );
export const uuid = (value: string) => /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
export function numberParam(
  value: string | null,
  fallback: number,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
) {
  const n = value === null ? fallback : /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(n) && n >= min && n <= max
    ? Effect.succeed(n)
    : fail("invalid_request");
}
