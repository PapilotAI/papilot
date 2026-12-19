import { and, count, desc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import * as Effect from "effect/Effect";
import { SHARE_LIMITS as limits } from "../../../../src/share-contract.ts";
import * as C from "../../packages/contracts/src/shares.ts";
import {
  relayShareComments as comments,
  relayShareParticipants as people,
  relayShareSnapshots as snapshots,
  relayShares,
} from "../persistence/schema.ts";
import {
  decode,
  empty,
  fail,
  Failure,
  hash,
  id,
  json,
  numberParam,
  secret,
  textField,
  uuid,
  type Db,
} from "./core.ts";

type Comment = typeof comments.$inferSelect;
type Participant = typeof people.$inferSelect;

const ref = (p: Participant) => ({ participantId: p.id, displayName: p.displayName });
const fields = ({
  snapshotId,
  kind,
  page,
  rect,
  rects,
  quote,
  body,
}: typeof C.ShareGuestCommentCreate.Type) => ({ snapshotId, kind, page, rect, rects, quote, body });
const state = (c: Comment) => ({
  ...fields(c),
  commentId: c.id,
  revision: c.revision,
  createdAt: c.createdAt.toISOString(),
  updatedAt: c.updatedAt.toISOString(),
});
const guest = (c: Comment) => ({ ...state(c), clientId: c.clientId });
const conflict = (c: Comment) =>
  Effect.fail(new Failure({ code: "revision_conflict", current: guest(c) }));
const validRect = ([x, y, x1, y1]: typeof C.ShareRect.Type) =>
  0 <= x && x <= x1 && x1 <= 1 && 0 <= y && y <= y1 && y1 <= 1;
const next = Effect.fnUntraced(function* (db: Db, shareId: string) {
  const [row] = yield* db
    .update(relayShares)
    .set({ nextSeq: sql`${relayShares.nextSeq} + 1` })
    .where(eq(relayShares.id, shareId))
    .returning({ seq: relayShares.nextSeq });
  return row!.seq;
});
export const latest = Effect.fnUntraced(function* (db: Db, shareId: string) {
  const [snapshot] = yield* db
    .select()
    .from(snapshots)
    .where(and(eq(snapshots.shareId, shareId), eq(snapshots.status, "ready")))
    .orderBy(desc(snapshots.version))
    .limit(1);
  return snapshot;
});

export const participant = Effect.fnUntraced(function* (
  db: Db,
  shareId: string,
  body: unknown,
  existing?: Participant,
) {
  const { displayName } = yield* decode(C.ShareParticipantCreateRequest, body);
  yield* textField(displayName, limits.displayNameChars);
  if (existing) {
    yield* db
      .update(people)
      .set({ displayName, seq: yield* next(db, shareId), lastSeenAt: new Date() })
      .where(and(eq(people.shareId, shareId), eq(people.id, existing.id)));
    return json({ participantId: existing.id, displayName });
  }
  const [total] = yield* db.select({ n: count() }).from(people).where(eq(people.shareId, shareId));
  if (total!.n >= limits.participantsPerShare) return yield* fail("quota_exceeded");
  const participantId = id("prt");
  const participantToken = secret();
  yield* db.insert(people).values({
    id: participantId,
    shareId,
    displayName,
    tokenHash: yield* hash(participantToken),
    seq: yield* next(db, shareId),
  });
  return json({ participantId, participantToken, displayName }, 201);
});

const pageSize = (query: URLSearchParams) =>
  numberParam(query.get("limit"), limits.pageSize, 1, limits.pageSize);

export const ownComments = Effect.fnUntraced(function* (
  db: Db,
  p: Participant,
  query: URLSearchParams,
) {
  const limit = yield* pageSize(query);
  const after = query.get("after");
  const own = and(eq(comments.shareId, p.shareId), eq(comments.participantId, p.id));
  let cursor;
  if (after !== null) {
    if (!/^cmt_[a-z2-7]{20}$/.test(after)) return yield* fail("invalid_request");
    const [prior] = yield* db
      .select()
      .from(comments)
      .where(and(own, eq(comments.id, after)));
    if (!prior) return yield* fail("invalid_request");
    cursor = or(
      gt(comments.createdAt, prior.createdAt),
      and(eq(comments.createdAt, prior.createdAt), gt(comments.id, prior.id)),
    );
  }
  const rows = yield* db
    .select()
    .from(comments)
    .where(and(own, isNull(comments.deletedAt), cursor))
    .orderBy(comments.createdAt, comments.id)
    .limit(limit + 1);
  return json({
    comments: rows.slice(0, limit).map(guest),
    next: rows.length > limit ? rows[limit - 1]!.id : null,
  });
});

export const writeComment = Effect.fnUntraced(function* (
  db: Db,
  person: Participant,
  clientId: string,
  body: unknown,
  deletion: URLSearchParams | null,
) {
  if (!uuid(clientId)) return yield* fail("invalid_request");
  const { shareId, id: participantId } = person;
  const own = and(eq(comments.shareId, shareId), eq(comments.participantId, participantId));
  const key = and(own, eq(comments.clientId, clientId));
  const [current] = yield* db.select().from(comments).where(key);
  if (current?.deletedAt) return deletion ? empty() : yield* fail("deleted");
  if (deletion || (typeof body === "object" && body && "baseRevision" in body)) {
    if (!current) return yield* fail("not_found");
    const edit = deletion ? null : yield* decode(C.ShareGuestCommentEdit, body);
    const revision = edit?.baseRevision ?? (yield* numberParam(deletion!.get("revision"), 0, 1));
    if (revision !== current.revision) return yield* conflict(current);
    if (edit) yield* textField(edit.body, limits.bodyChars, current.kind === "delete");
    const now = new Date();
    const [updated] = yield* db
      .update(comments)
      .set({
        ...(edit ? { body: edit.body } : { deletedAt: now }),
        seq: yield* next(db, shareId),
        revision: revision + 1,
        updatedAt: now,
      })
      .where(key)
      .returning();
    return edit ? json(guest(updated!)) : empty();
  }
  const input = yield* decode(C.ShareGuestCommentCreate, body);
  if (current) {
    if (JSON.stringify(fields(current)) !== JSON.stringify(fields(input)))
      return yield* conflict(current);
    return json(guest(current));
  }
  yield* textField(input.body, limits.bodyChars, input.kind === "delete");
  yield* textField(input.quote, limits.quoteChars, true);
  if (input.rects.length > limits.rectsPerComment) return yield* fail("too_large");
  if (!validRect(input.rect) || !input.rects.every(validRect))
    return yield* fail("invalid_request");
  const snapshot = yield* latest(db, shareId);
  if (!snapshot || input.snapshotId !== snapshot.id) return yield* fail("stale_snapshot");
  if (input.page < 0 || input.page >= snapshot.pageCount) return yield* fail("invalid_request");
  const [total] = yield* db.select({ n: count() }).from(comments).where(own);
  if (total!.n >= limits.commentsPerParticipant) return yield* fail("quota_exceeded");
  const [created] = yield* db
    .insert(comments)
    .values({
      ...input,
      id: id("cmt"),
      shareId,
      participantId,
      clientId,
      seq: yield* next(db, shareId),
    })
    .returning();
  return json(guest(created!), 201);
});

// Two indexed scans in the same repeatable-read transaction. Each can contribute
// at most limit + 1 rows to the merged window, including the lookahead row.
export const changes = Effect.fnUntraced(function* (
  db: Db,
  shareId: string,
  query: URLSearchParams,
) {
  const after = yield* numberParam(query.get("after"), 0);
  const limit = yield* pageSize(query);
  const edits = yield* db
    .select()
    .from(comments)
    .where(and(eq(comments.shareId, shareId), gt(comments.seq, after)))
    .orderBy(comments.seq)
    .limit(limit + 1);
  const renames = yield* db
    .select()
    .from(people)
    .where(and(eq(people.shareId, shareId), gt(people.seq, after)))
    .orderBy(people.seq)
    .limit(limit + 1);
  const window = [...edits, ...renames].sort((a, b) => a.seq - b.seq).slice(0, limit);
  const ids = [
    ...new Set(window.flatMap((row) => ("participantId" in row ? [row.participantId] : []))),
  ];
  const names =
    ids.length === 0
      ? []
      : yield* db
          .select()
          .from(people)
          .where(and(eq(people.shareId, shareId), inArray(people.id, ids)))
          .orderBy(people.id);
  return json({
    changes: window.map((row) =>
      "participantId" in row
        ? {
            type: "comment",
            seq: row.seq,
            comment: {
              ...state(row),
              participantId: row.participantId,
              deletedAt: row.deletedAt?.toISOString() ?? null,
            },
          }
        : { type: "participant", seq: row.seq, participant: ref(row) },
    ),
    participants: names.map(ref),
    cursor: window.at(-1)?.seq ?? after,
    more: edits.length + renames.length > limit,
  } satisfies typeof C.ShareChangesResponse.Type);
});
