import { and, eq, inArray, lte, sql, type SQL } from "drizzle-orm";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import {
  SHARE_LIMITS as limits,
  SHARE_HEADER_PDF_PAGES,
  SHARE_HEADER_PDF_SHA256,
} from "../../../../src/share-contract.ts";
import type * as C from "../../packages/contracts/src/shares.ts";
import { relayShareGc as gc, relayShares as shares } from "../persistence/schema.ts";
import {
  fail,
  Failure,
  json,
  numberParam,
  status,
  type Db,
  type Share,
  type Transaction,
} from "./core.ts";
import { deleteExpiredSessions } from "./sessions.ts";

export interface Objects {
  /** Store the stream and return its size. Reject a SHA-256 mismatch with a Failure, storing nothing. */
  put(key: string, stream: ReadableStream<Uint8Array>, sha256: string): Promise<number>;
  get(key: string, prefixBytes?: number): Promise<ReadableStream<Uint8Array> | null>;
  /** Delete the object, or every object under a key that ends in "/". */
  delete(key: string): Promise<void>;
}
export class ObjectStoreError extends Data.TaggedError("ObjectStoreError")<{
  operation: "get" | "put";
}> {}

const objectRequest = <A>(operation: "get" | "put", run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (error) => (error instanceof Failure ? error : new ObjectStoreError({ operation })),
  });

/** The share's PDF, or null until its upload is finalized. */
export function storedPdf({ objectKey, byteSize, sha256, pageCount }: Share) {
  return objectKey !== null && byteSize !== null && sha256 !== null && pageCount !== null
    ? { objectKey, byteSize, sha256, pageCount }
    : null;
}
type StoredPdf = NonNullable<ReturnType<typeof storedPdf>>;
export const pdfView = ({ byteSize, sha256, pageCount }: StoredPdf): typeof C.SharePdf.Type => ({
  byteSize,
  sha256,
  pageCount,
});

export const download = Effect.fnUntraced(function* (objects: Objects, pdf: StoredPdf) {
  const stream = yield* objectRequest("get", () => objects.get(pdf.objectKey));
  if (!stream) return yield* fail("not_found");
  return new Response(stream, {
    headers: {
      "content-type": "application/pdf",
      "content-length": String(pdf.byteSize),
      "content-disposition": 'attachment; filename="paper.pdf"',
      "content-security-policy": "sandbox; default-src 'none'",
    },
  });
});

/** What the headers of an upload announce. The object key holds the hash, so the same PDF always lands on the same key. */
export const announcedPdf = Effect.fnUntraced(function* (shareId: string, headers: Headers) {
  const byteSize = yield* numberParam(headers.get("content-length"), NaN, 1);
  if (byteSize > limits.pdfBytes) return yield* fail("too_large");
  const pageCount = yield* numberParam(headers.get(SHARE_HEADER_PDF_PAGES), NaN, 1, 2147483647);
  const sha256 = headers.get(SHARE_HEADER_PDF_SHA256) ?? "";
  if (!/^[0-9a-f]{64}$/.test(sha256)) return yield* fail("invalid_request");
  return { objectKey: shareId + "/" + sha256, byteSize, sha256, pageCount };
});

export const upload = Effect.fnUntraced(function* (
  transaction: Transaction,
  objects: Objects,
  shareId: string,
  pdf: StoredPdf,
  body: ReadableStream<Uint8Array> | null,
) {
  if (!body) return yield* fail("invalid_request");
  const { objectKey } = pdf;
  const size = yield* objectRequest("put", () => objects.put(objectKey, body, pdf.sha256));
  const magic = yield* objectRequest("get", async () => {
    const prefix = await objects.get(objectKey, 5);
    return prefix && new Response(prefix).text();
  });
  // The transfer holds no database lock, so the share is read again here. An
  // upload that loses commits the cleanup of its object before it answers,
  // including when the share was deleted meanwhile.
  const result = yield* transaction((db) =>
    Effect.gen(function* () {
      const [share] = yield* db.select().from(shares).where(eq(shares.id, shareId)).for("update");
      const now = new Date();
      const lifecycle = share ? status(share, now) : "not_found";
      const stored = share && storedPdf(share);
      // The same PDF was stored by another request: this object is the share's, not a loser's.
      if (stored?.objectKey === objectKey) return lifecycle === "active" ? stored : lifecycle;
      const error =
        lifecycle !== "active"
          ? lifecycle
          : stored
            ? "upload_conflict"
            : size !== pdf.byteSize
              ? "hash_mismatch"
              : magic !== "%PDF-"
                ? "not_pdf"
                : null;
      if (error) {
        yield* db
          .insert(gc)
          .values({ objectKey, reason: error })
          .onConflictDoUpdate({ target: gc.objectKey, set: { enqueuedAt: now, reason: error } });
        return error;
      }
      // An earlier upload of these bytes may have lost and queued this key.
      yield* db.delete(gc).where(eq(gc.objectKey, objectKey));
      yield* db
        .update(shares)
        .set({ ...pdf, updatedAt: now })
        .where(eq(shares.id, shareId));
      return pdf;
    }),
  );
  if (typeof result === "string") return yield* fail(result);
  return json(pdfView(result));
});

/** Delete share rows and enqueue everything stored under each share: its PDF, and any object an interrupted upload left without a row. */
export const deleteShares = Effect.fnUntraced(function* (db: Db, where: SQL, reason: string) {
  const gone = yield* db.delete(shares).where(where).returning({ id: shares.id });
  const objects = gone.map(({ id }) => ({ objectKey: id + "/", reason }));
  if (objects.length) yield* db.insert(gc).values(objects).onConflictDoNothing();
});

export const collect = Effect.fnUntraced(function* (
  transaction: Transaction,
  objects: Objects,
  now = new Date(),
) {
  const queue = yield* transaction((db) =>
    Effect.gen(function* () {
      yield* deleteExpiredSessions(db, now);
      const expired = yield* db
        .select({ id: shares.id })
        .from(shares)
        .where(lte(shares.purgeAfter, now))
        .orderBy(shares.id)
        .limit(50)
        .for("update", { skipLocked: true });
      if (expired.length) {
        yield* deleteShares(
          db,
          inArray(
            shares.id,
            expired.map((row) => row.id),
          ),
          "purge",
        );
      }
      return yield* db.select().from(gc).orderBy(gc.attempts, gc.enqueuedAt).limit(100);
    }),
  );
  for (const item of queue) {
    const done = yield* Effect.promise(() =>
      objects.delete(item.objectKey).then(
        () => true,
        () => false,
      ),
    );
    yield* transaction((db) =>
      Effect.gen(function* () {
        const same = and(eq(gc.objectKey, item.objectKey), eq(gc.enqueuedAt, item.enqueuedAt));
        if (done) yield* db.delete(gc).where(same);
        else
          yield* db
            .update(gc)
            .set({ attempts: sql`${gc.attempts} + 1`, lastError: "Object deletion failed" })
            .where(same);
      }),
    );
  }
});
