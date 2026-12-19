import { and, count, eq, inArray, lte, max, ne, sql } from "drizzle-orm";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { SHARE_LIMITS as limits } from "../../../../src/share-contract.ts";
import * as C from "../../packages/contracts/src/shares.ts";
import {
  relayShareSnapshots as snapshots,
  relayShareGc as gc,
  relayShares as shares,
} from "../persistence/schema.ts";
import {
  day,
  decode,
  fail,
  Failure,
  id,
  json,
  status,
  uuid,
  type Db,
  type Transaction,
} from "./core.ts";

type Snapshot = typeof snapshots.$inferSelect;
export interface Objects {
  /** Stream with the supplied SHA-256 checksum. Reject checksum mismatches with a Failure. */
  put(key: string, stream: ReadableStream<Uint8Array>, sha256: string): Promise<number>;
  get(key: string, prefixBytes?: number): Promise<ReadableStream<Uint8Array> | null>;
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

export const reservation = (row: Snapshot) => ({
  snapshotId: row.id,
  uploadId: row.uploadId,
  version: row.version,
  status: row.status,
});
const ready = (row: Snapshot) =>
  json({
    ...reservation(row),
    status: "ready",
    byteSize: row.byteSize,
    sha256: row.sha256,
  } satisfies typeof C.ShareSnapshotUploadResponse.Type);

export const reserve = Effect.fnUntraced(function* (db: Db, shareId: string, body: unknown) {
  const input = yield* decode(C.ShareSnapshotReserveRequest, body);
  const { uploadId, byteSize, pageCount, sha256 } = input;
  if (byteSize > limits.pdfBytes) return yield* fail("too_large");
  if (
    !uuid(uploadId) ||
    byteSize < 1 ||
    pageCount < 1 ||
    pageCount > 2147483647 ||
    !/^[0-9a-f]{64}$/.test(sha256)
  ) {
    return yield* fail("invalid_request");
  }
  const scope = eq(snapshots.shareId, shareId);
  const [existing] = yield* db
    .select()
    .from(snapshots)
    .where(and(scope, eq(snapshots.uploadId, uploadId)));
  if (existing) {
    if (
      existing.byteSize !== byteSize ||
      existing.sha256 !== sha256 ||
      existing.pageCount !== pageCount
    ) {
      return yield* fail("upload_conflict");
    }
    return json(reservation(existing));
  }
  const [total] = yield* db
    .select({ n: count() })
    .from(snapshots)
    .where(and(scope, ne(snapshots.status, "failed")));
  if (total!.n >= limits.snapshotsPerShare) return yield* fail("quota_exceeded");
  const [last] = yield* db
    .select({ version: max(snapshots.version) })
    .from(snapshots)
    .where(scope);
  const snapshotId = id("snp");
  const [created] = yield* db
    .insert(snapshots)
    .values({
      ...input,
      id: snapshotId,
      shareId,
      version: (last?.version ?? 0) + 1,
      objectKey: shareId + "/" + snapshotId,
    })
    .returning();
  return json(reservation(created!), 201);
});

const key = (shareId: string, snapshotId: string) =>
  and(eq(snapshots.shareId, shareId), eq(snapshots.id, snapshotId));
export const findSnapshot = Effect.fnUntraced(function* (
  db: Db,
  shareId: string,
  snapshotId: string,
) {
  const [row] = yield* db.select().from(snapshots).where(key(shareId, snapshotId));
  if (!row) return yield* fail("not_found");
  return row;
});
export const pdf = Effect.fnUntraced(function* (objects: Objects, row: Snapshot) {
  if (row.status !== "ready") return yield* fail("not_found");
  const stream = yield* objectRequest("get", () => objects.get(row.objectKey));
  if (!stream) return yield* fail("not_found");
  return new Response(stream, {
    headers: {
      "content-type": "application/pdf",
      "content-length": String(row.byteSize),
      "content-disposition": 'attachment; filename="paper.pdf"',
      "content-security-policy": "sandbox; default-src 'none'",
    },
  });
});

export const upload = Effect.fnUntraced(function* (
  transaction: Transaction,
  objects: Objects,
  row: Snapshot,
  request: Request,
) {
  if (row.status === "ready") return ready(row);
  if (row.status !== "pending") return yield* fail("upload_conflict");
  const length = Number(request.headers.get("content-length"));
  if (length > limits.pdfBytes) return yield* fail("too_large");
  const stream = request.body;
  if (!stream || length !== row.byteSize) return yield* fail("invalid_request");
  const size = yield* objectRequest("put", () => objects.put(row.objectKey, stream, row.sha256));
  const magic = yield* objectRequest("get", async () => {
    const prefix = await objects.get(row.objectKey, 5);
    return prefix && new Response(prefix).text();
  });
  // The object transfer never holds a database lock. Commit cleanup before
  // returning a failure, including when the account disappeared during PUT.
  const { shareId, objectKey } = row;
  const result = yield* transaction((db) =>
    Effect.gen(function* () {
      const [share] = yield* db.select().from(shares).where(eq(shares.id, shareId)).for("update");
      const [snapshot] = yield* db
        .select()
        .from(snapshots)
        .where(key(shareId, row.id))
        .for("update");
      const now = new Date();
      const lifecycle = share ? status(share, now) : "not_found";
      // A concurrent identical upload already finalized this immutable object.
      if (snapshot?.status === "ready") return lifecycle === "active" ? null : lifecycle;
      const error =
        lifecycle !== "active"
          ? lifecycle
          : snapshot?.status !== "pending"
            ? "upload_conflict"
            : size !== row.byteSize
              ? "hash_mismatch"
              : magic !== "%PDF-"
                ? "not_pdf"
                : null;
      if (error) {
        yield* db
          .insert(gc)
          .values({ objectKey, reason: error })
          .onConflictDoUpdate({
            target: gc.objectKey,
            set: { enqueuedAt: now, reason: error },
          });
        if (snapshot?.status === "pending") {
          yield* db.update(snapshots).set({ status: "failed" }).where(key(shareId, row.id));
        }
        return error;
      }
      yield* db
        .update(snapshots)
        .set({ status: "ready", readyAt: now })
        .where(key(shareId, row.id));
      return null;
    }),
  );
  if (result) return yield* fail(result);
  return ready(row);
});

export const collect = Effect.fnUntraced(function* (
  transaction: Transaction,
  objects: Objects,
  now = new Date(),
) {
  const queue = yield* transaction((db) =>
    Effect.gen(function* () {
      const expired = yield* db
        .select({ id: shares.id })
        .from(shares)
        .where(lte(shares.purgeAfter, now))
        .orderBy(shares.id)
        .limit(50)
        .for("update", { skipLocked: true });
      if (expired.length) {
        const ids = expired.map((row) => row.id);
        yield* db.execute(sql`insert into ${gc} (object_key, reason)
        select object_key, 'purge' from ${snapshots} where ${inArray(snapshots.shareId, ids)} on conflict do nothing`);
        yield* db.delete(shares).where(inArray(shares.id, ids));
      }
      yield* db.execute(sql`with failed as (
      update ${snapshots} set status = 'failed'
      where status = 'pending' and created_at <= ${new Date(+now - day).toISOString()} returning object_key
    ) insert into ${gc} (object_key, reason) select object_key, 'timeout' from failed on conflict do nothing`);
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
