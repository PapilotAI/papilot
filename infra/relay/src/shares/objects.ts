import { and, desc, eq, inArray, lte, sql, type SQL } from "drizzle-orm";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import {
  SHARE_LIMITS as limits,
  SHARE_HEADER_PDF_PAGES,
  SHARE_HEADER_PDF_SHA256,
} from "../../../../src/share-contract.ts";
import type * as C from "../../packages/contracts/src/shares.ts";
import {
  relayShareGc as gc,
  relayShares as shares,
  relayShareVersions as versions,
} from "../persistence/schema.ts";
import {
  fail,
  Failure,
  json,
  lockOwner,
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

export type Version = typeof versions.$inferSelect;

/** A share's versions, oldest first: numbered from 1 without gaps, so the last one is the latest. */
export const versionsOf = (db: Db, shareId: string) =>
  db.select().from(versions).where(eq(versions.shareId, shareId)).orderBy(versions.version);

/** One version of a share: the one with that number, or the latest. */
export const versionOf = Effect.fnUntraced(function* (db: Db, shareId: string, version?: number) {
  const of = eq(versions.shareId, shareId);
  const [found] = yield* db
    .select()
    .from(versions)
    .where(version === undefined ? of : and(of, eq(versions.version, version)))
    .orderBy(desc(versions.version))
    .limit(1);
  return found ?? null;
});

/** A version number as a path or query names it. */
export const versionNumber = (value: string | null) => numberParam(value, NaN, 1, 2147483647);

/**
 * A version as its author sees it. Whether the service still keeps its file depends on comments
 * that reviewers have written and not sent, so the author is told what was uploaded and no more.
 */
export const versionView = (v: Version): typeof C.ShareVersion.Type => ({
  version: v.version,
  createdAt: v.createdAt.toISOString(),
  pdf: { byteSize: v.byteSize, sha256: v.sha256, pageCount: v.pageCount },
});
/** A version as a reviewer sees it: without its file it cannot be opened. */
export const guestVersionView = (v: Version): typeof C.ShareGuestVersion.Type => ({
  version: v.version,
  createdAt: v.createdAt.toISOString(),
  pdf: v.objectKey === null ? null : { byteSize: v.byteSize, pageCount: v.pageCount },
});

export const download = Effect.fnUntraced(function* (
  objects: Objects,
  pdf: { objectKey: string; byteSize: number },
) {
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

/**
 * The bytes of an account's PDFs: every version whose file is kept, on ended shares too until they
 * are purged. A live share still waiting for its first PDF counts as the largest PDF allowed.
 */
export const storedBytes = Effect.fnUntraced(function* (db: Db, owner: string) {
  const [stored] = yield* db
    .select({
      bytes: sql`coalesce(sum(case
        when exists (select 1 from relay_share_versions v where v.share_id = relay_shares.id)
          then (select coalesce(sum(v.byte_size), 0) from relay_share_versions v
                where v.share_id = relay_shares.id and v.object_key is not null)
        when relay_shares.status = 'active' and relay_shares.expires_at > now()
          then ${limits.pdfBytes}
        else 0 end), 0)`.mapWith(Number),
    })
    .from(shares)
    .where(eq(shares.ownerUserId, owner));
  return stored!.bytes;
});

/** Whether a version of this size is more than the account may still store. */
const overQuota = Effect.fnUntraced(function* (db: Db, owner: string, pdf: Announced) {
  // The first version takes the room its share has held since it was created.
  if (pdf.version === 1) return false;
  return (yield* storedBytes(db, owner)) + pdf.byteSize > limits.storedBytesPerAccount;
});

/**
 * What the headers of an upload announce. The object key holds the version and the hash, so the
 * same PDF always lands on the same key, and another PDF sent for that version never replaces it.
 */
export const announcedPdf = Effect.fnUntraced(function* (
  shareId: string,
  version: number,
  headers: Headers,
) {
  const byteSize = yield* numberParam(headers.get("content-length"), NaN, 1);
  if (byteSize > limits.pdfBytes) return yield* fail("too_large");
  const pageCount = yield* numberParam(headers.get(SHARE_HEADER_PDF_PAGES), NaN, 1, 2147483647);
  const sha256 = headers.get(SHARE_HEADER_PDF_SHA256) ?? "";
  if (!/^[0-9a-f]{64}$/.test(sha256)) return yield* fail("invalid_request");
  const objectKey = shareId + "/v" + version + "-" + sha256;
  return { shareId, version, objectKey, byteSize, sha256, pageCount };
});
type Announced = Effect.Success<ReturnType<typeof announcedPdf>>;

/**
 * Before the bytes of a version are taken: the version it already is, or the upload to run. Only
 * the version after the latest can be added, so numbers have no gaps.
 */
export const beginUpload = Effect.fnUntraced(function* (db: Db, share: Share, pdf: Announced) {
  const stored = yield* versionOf(db, share.id, pdf.version);
  if (stored) {
    // A version never takes a second PDF. Sending its own again changes nothing.
    if (stored.sha256 !== pdf.sha256) return yield* fail("upload_conflict");
    return json(versionView(stored));
  }
  const latest = yield* versionOf(db, share.id);
  if (pdf.version !== (latest?.version ?? 0) + 1) return yield* fail("invalid_request");
  // Asked again once the bytes are stored, under the owner's lock. This spares a transfer that
  // cannot fit.
  if (yield* overQuota(db, share.ownerUserId, pdf)) return yield* fail("quota_exceeded");
  return { ...pdf, owner: share.ownerUserId };
});

export const upload = Effect.fnUntraced(function* (
  transaction: Transaction,
  objects: Objects,
  pdf: Announced & { owner: string },
  body: ReadableStream<Uint8Array> | null,
) {
  if (!body) return yield* fail("invalid_request");
  const { shareId, version, objectKey } = pdf;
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
      yield* lockOwner(db, pdf.owner);
      const [share] = yield* db.select().from(shares).where(eq(shares.id, shareId)).for("update");
      const now = new Date();
      const lifecycle = share ? status(share, now) : "not_found";
      const stored = share && (yield* versionOf(db, shareId, version));
      const discard = (reason: string) =>
        db
          .insert(gc)
          .values({ objectKey, reason })
          .onConflictDoUpdate({ target: gc.objectKey, set: { enqueuedAt: now, reason } });
      if (stored?.sha256 === pdf.sha256) {
        // The same PDF was stored by another request: this object is the version's, not a
        // loser's, unless a later version has taken its file away since.
        if (stored.objectKey === null) yield* discard("superseded");
        return lifecycle === "active" ? stored : lifecycle;
      }
      const error =
        lifecycle !== "active"
          ? lifecycle
          : stored
            ? "upload_conflict"
            : size !== pdf.byteSize
              ? "hash_mismatch"
              : magic !== "%PDF-"
                ? "not_pdf"
                : (yield* overQuota(db, pdf.owner, pdf))
                  ? "quota_exceeded"
                  : null;
      if (error) {
        yield* discard(error);
        return error;
      }
      // An earlier upload of these bytes may have lost and queued this key.
      yield* db.delete(gc).where(eq(gc.objectKey, objectKey));
      const [added] = yield* db
        .insert(versions)
        .values({
          shareId,
          version,
          objectKey,
          byteSize: pdf.byteSize,
          sha256: pdf.sha256,
          pageCount: pdf.pageCount,
          createdAt: now,
        })
        .returning();
      // The files of earlier versions that no comment is on are no longer needed: a reviewer
      // opens an earlier version to see their comments where they made them. A deleted comment
      // does not count, and one that is not sent does. The rows stay, without a file.
      yield* db.execute(sql`
        with unused as (
          select v.version, v.object_key from relay_share_versions v
          where v.share_id = ${shareId} and v.version < ${version} and v.object_key is not null
            and not exists (
              select 1 from relay_share_comments c
              where c.share_id = v.share_id and c.version = v.version and c.deleted_at is null
            )
        ), dropped as (
          update relay_share_versions v set object_key = null
          from unused where v.share_id = ${shareId} and v.version = unused.version
        )
        insert into relay_share_gc (object_key, reason)
        select object_key, 'superseded' from unused
        on conflict (object_key) do update set enqueued_at = now(), reason = excluded.reason`);
      return added!;
    }),
  );
  if (typeof result === "string") return yield* fail(result);
  return json(versionView(result));
});

/** Delete share rows and enqueue everything stored under each share: the PDFs of its versions, and any object an interrupted upload left without a row. */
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
