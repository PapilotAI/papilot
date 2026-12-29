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
  matches,
  numberParam,
  secret,
  textField,
  uuid,
  type Db,
} from "./core.ts";
import type { Session } from "./sessions.ts";

type Comment = typeof comments.$inferSelect;
type Participant = typeof people.$inferSelect;

const ref = (p: Participant) => ({ participantId: p.id, displayName: p.displayName });
const authorRef = (p: Participant) => ({ ...ref(p), email: p.accountEmail });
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
// Takes `size` consecutive numbers and returns the last of them.
const next = Effect.fnUntraced(function* (db: Db, shareId: string, size = 1) {
  const [row] = yield* db
    .update(relayShares)
    .set({ nextSeq: sql`${relayShares.nextSeq} + ${size}` })
    .where(eq(relayShares.id, shareId))
    .returning({ seq: relayShares.nextSeq });
  return row!.seq;
});

const one = (p: Participant) => and(eq(people.shareId, p.shareId), eq(people.id, p.id));
const ownedBy = (p: Participant) =>
  and(eq(comments.shareId, p.shareId), eq(comments.participantId, p.id));

/** The guest of this share whose browser holds the token. An account's participant has none. */
export const guestParticipant = Effect.fnUntraced(function* (
  db: Db,
  shareId: string,
  tokenHash: string,
) {
  const [guest] = yield* db
    .select()
    .from(people)
    .where(and(eq(people.shareId, shareId), eq(people.tokenHash, tokenHash)));
  return guest?.tokenHash && matches(guest.tokenHash, tokenHash) ? guest : null;
});

/** The one participant an account has on this share, if it has commented here. */
export const accountParticipant = Effect.fnUntraced(function* (
  db: Db,
  shareId: string,
  userId: string,
) {
  const [own] = yield* db
    .select()
    .from(people)
    .where(and(eq(people.shareId, shareId), eq(people.accountUserId, userId)));
  return own ?? null;
});

const displayNameIn = Effect.fnUntraced(function* (body: unknown) {
  const input = yield* decode(C.ShareParticipantCreateRequest, body);
  const displayName = shareDisplayName(input.displayName);
  yield* textField(displayName, limits.displayNameChars);
  return displayName;
});

/** A new guest with a token of their own, or the participant of the signed-in account. */
export const join = Effect.fnUntraced(function* (
  db: Db,
  shareId: string,
  body: unknown,
  session: Session | null,
) {
  const displayName = yield* displayNameIn(body);
  // An account has one participant per share, so a second device gets the first one's.
  const own = session && (yield* accountParticipant(db, shareId, session.userId));
  if (own) return json(ref(own) satisfies typeof C.ShareParticipantCreateResponse.Type);
  const [total] = yield* db.select({ n: count() }).from(people).where(eq(people.shareId, shareId));
  if (total!.n >= limits.participantsPerShare) return yield* fail("quota_exceeded");
  const participantId = id("prt");
  const participantToken = session ? null : secret();
  yield* db.insert(people).values({
    id: participantId,
    shareId,
    displayName,
    tokenHash: participantToken && (yield* hash(participantToken)),
    accountUserId: session?.userId ?? null,
    accountEmail: session?.email ?? null,
    seq: yield* next(db, shareId),
  });
  return json(
    {
      participantId,
      ...(participantToken ? { participantToken } : {}),
      displayName,
    } satisfies typeof C.ShareParticipantCreateResponse.Type,
    201,
  );
});

export const rename = Effect.fnUntraced(function* (db: Db, p: Participant, body: unknown) {
  const displayName = yield* displayNameIn(body);
  // The same name again is a retry: it changes nothing and records no change.
  if (displayName !== p.displayName)
    yield* db
      .update(people)
      .set({ displayName, seq: yield* next(db, p.shareId), lastSeenAt: new Date() })
      .where(one(p));
  return json({ participantId: p.id, displayName } satisfies typeof C.ShareParticipantRef.Type);
});

/**
 * Who the signed-in account is on this share, after it took over the guest
 * whose token the browser sent. A token that names no guest here is ignored,
 * so sending the request again changes nothing.
 */
export const claim = Effect.fnUntraced(function* (
  db: Db,
  shareId: string,
  session: Session,
  tokenHash: string | null,
) {
  const own = yield* accountParticipant(db, shareId, session.userId);
  const guest = tokenHash && (yield* guestParticipant(db, shareId, tokenHash));
  const answer = (p: Participant | null) =>
    json({ participant: p && ref(p) } satisfies typeof C.ShareParticipantClaimResponse.Type);
  if (!guest) return answer(own);
  if (!own) {
    // The guest becomes the account's participant: its token ends, and the author sees the address.
    yield* db
      .update(people)
      .set({
        tokenHash: null,
        accountUserId: session.userId,
        accountEmail: session.email,
        seq: yield* next(db, shareId),
        lastSeenAt: new Date(),
      })
      .where(one(guest));
    return answer(guest);
  }
  // The account already commented here from another device. The guest's comments
  // move to its participant in one statement, deleted ones too, so their client
  // ids stay taken. Each gets a new sequence number in its old order, and a
  // client id the account's participant already uses is replaced.
  const [total] = yield* db.select({ n: count() }).from(comments).where(ownedBy(guest));
  const size = total!.n;
  if (size > 0) {
    // A move adds to the account's participant like new comments would. Without the limit, a guest
    // filled and handed over again and again would put any number of rows on one share.
    const [held] = yield* db.select({ n: count() }).from(comments).where(ownedBy(own));
    if (held!.n + size > limits.commentsPerParticipant) return yield* fail("quota_exceeded");
    const last = yield* next(db, shareId, size);
    yield* db.execute(sql`
      update relay_share_comments as c
      set participant_id = ${own.id},
          seq = ${last - size}::bigint + moved.nth,
          client_id = case when moved.taken then gen_random_uuid() else c.client_id end
      from (
        select g.id,
          row_number() over (order by g.seq) as nth,
          exists (
            select 1 from relay_share_comments o
            where o.participant_id = ${own.id} and o.client_id = g.client_id
          ) as taken
        from relay_share_comments g
        where g.share_id = ${shareId} and g.participant_id = ${guest.id}
      ) moved
      where c.id = moved.id`);
  }
  yield* db.delete(people).where(one(guest));
  return answer(own);
});

const pageSize = (query: URLSearchParams) =>
  numberParam(query.get("limit"), limits.pageSize, 1, limits.pageSize);

/** A signed-in account that has not commented on this share has nothing to list. */
export const noComments = Effect.fnUntraced(function* (query: URLSearchParams) {
  yield* pageSize(query);
  // `after` names one of the reviewer's own comments, and there are none.
  if (query.get("after") !== null) return yield* fail("invalid_request");
  return json({
    participant: null,
    comments: [],
    next: null,
  } satisfies typeof C.ShareGuestCommentsResponse.Type);
});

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
        : { type: "participant", seq: row.seq, participant: authorRef(row) },
    ),
    participants: names.map(authorRef),
    cursor: window.at(-1)?.seq ?? after,
    more: edits.length + renames.length > limit,
  } satisfies typeof C.ShareChangesResponse.Type);
});
