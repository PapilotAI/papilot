import { and, count, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import * as Effect from "effect/Effect";
import { SHARE_LIMITS as limits, shareDisplayName } from "../../../../src/share-contract.ts";
import * as C from "../../packages/contracts/src/shares.ts";
import {
  relayShareComments as comments,
  relayShareParticipants as people,
  relayShares,
} from "../persistence/schema.ts";
import {
  decode,
  empty,
  fail,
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
const state = (c: Comment) => ({
  commentId: c.id,
  kind: c.kind,
  page: c.page,
  rect: c.rect,
  rects: c.rects,
  quote: c.quote,
  body: c.body,
  createdAt: c.createdAt.toISOString(),
  updatedAt: c.updatedAt.toISOString(),
});
const guest = (c: Comment): typeof C.ShareGuestComment.Type => ({
  ...state(c),
  clientId: c.clientId,
});
const validRect = ([x, y, x1, y1]: typeof C.ShareRect.Type) =>
  0 <= x && x <= x1 && x1 <= 1 && 0 <= y && y <= y1 && y1 <= 1;
// The caller holds the share row lock, so sequence order is commit order.
const next = Effect.fnUntraced(function* (db: Db, shareId: string) {
  const [row] = yield* db
    .update(relayShares)
    .set({ nextSeq: sql`${relayShares.nextSeq} + 1` })
    .where(eq(relayShares.id, shareId))
    .returning({ seq: relayShares.nextSeq });
  return row!.seq;
});

export const participant = Effect.fnUntraced(function* (
  db: Db,
  shareId: string,
  body: unknown,
  existing?: Participant,
) {
  const input = yield* decode(C.ShareParticipantCreateRequest, body);
  const displayName = shareDisplayName(input.displayName);
  yield* textField(displayName, limits.displayNameChars);
  if (existing) {
    // The same name again is a retry: it changes nothing and records no change.
    if (displayName !== existing.displayName)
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
const ownedBy = (p: Participant) =>
  and(eq(comments.shareId, p.shareId), eq(comments.participantId, p.id));

export const ownComments = Effect.fnUntraced(function* (
  db: Db,
  p: Participant,
  query: URLSearchParams,
) {
  const limit = yield* pageSize(query);
  const after = query.get("after");
  const own = ownedBy(p);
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
    participant: ref(p),
    comments: rows.slice(0, limit).map(guest),
    next: rows.length > limit ? rows[limit - 1]!.id : null,
  } satisfies typeof C.ShareGuestCommentsResponse.Type);
});

/** Create the comment, or replace the text of the one this participant already saved under `clientId`. */
export const putComment = Effect.fnUntraced(function* (
  db: Db,
  p: Participant,
  pageCount: number | null,
  clientId: string,
  body: unknown,
) {
  if (!uuid(clientId)) return yield* fail("invalid_request");
  const input = yield* decode(C.ShareGuestCommentPut, body);
  const own = ownedBy(p);
  const key = and(own, eq(comments.clientId, clientId));
  const [current] = yield* db.select().from(comments).where(key);
  if (current) {
    if (current.deletedAt) return yield* fail("deleted");
    // The mark never changes, so only the request's text is read. Saving the
    // stored text again is a retry: it changes nothing and records no change.
    yield* textField(input.body, limits.bodyChars, current.kind === "delete");
    if (input.body === current.body) return json(guest(current));
    const [updated] = yield* db
      .update(comments)
      .set({ body: input.body, seq: yield* next(db, p.shareId), updatedAt: new Date() })
      .where(key)
      .returning();
    return json(guest(updated!));
  }
  yield* textField(input.body, limits.bodyChars, input.kind === "delete");
  yield* textField(input.quote, limits.quoteChars, true);
  if (input.rects.length > limits.rectsPerComment) return yield* fail("too_large");
  if (!validRect(input.rect) || !input.rects.every(validRect))
    return yield* fail("invalid_request");
  if (pageCount === null || input.page < 0 || input.page >= pageCount)
    return yield* fail("invalid_request");
  const [total] = yield* db.select({ n: count() }).from(comments).where(own);
  if (total!.n >= limits.commentsPerParticipant) return yield* fail("quota_exceeded");
  const [created] = yield* db
    .insert(comments)
    .values({
      ...input,
      id: id("cmt"),
      shareId: p.shareId,
      participantId: p.id,
      clientId,
      seq: yield* next(db, p.shareId),
    })
    .returning();
  return json(guest(created!), 201);
});

/** Deletion is terminal: the row stays as a tombstone for its `clientId`, without the reviewer's text. */
export const deleteComment = Effect.fnUntraced(function* (
  db: Db,
  p: Participant,
  clientId: string,
) {
  if (!uuid(clientId)) return yield* fail("invalid_request");
  const key = and(ownedBy(p), eq(comments.clientId, clientId));
  const [current] = yield* db.select().from(comments).where(key);
  if (!current) return yield* fail("not_found");
  if (!current.deletedAt) {
    const now = new Date();
    yield* db
      .update(comments)
      .set({ body: "", quote: "", deletedAt: now, updatedAt: now, seq: yield* next(db, p.shareId) })
      .where(key);
  }
  return empty();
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
