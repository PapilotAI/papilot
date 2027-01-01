import { and, count, eq, gt, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import * as Effect from "effect/Effect";
import { SHARE_LIMITS as limits, shareDisplayName } from "../../../../src/share-contract.ts";
import * as C from "../../packages/contracts/src/shares.ts";
import {
  relayShareComments as comments,
  relayShareParticipants as people,
  relaySharePlacements as placements,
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
import { versionOf, type Version } from "./objects.ts";
import type { Session } from "./sessions.ts";

type Comment = typeof comments.$inferSelect;
type Participant = typeof people.$inferSelect;
type Placement = typeof placements.$inferSelect;
/** A comment the author has: it was sent at least once. */
type Sent = Comment & { seq: number; sentBody: string; sentAt: Date };
const isSent = (c: Comment): c is Sent =>
  c.seq !== null && c.sentBody !== null && c.sentAt !== null;

const ref = (p: Participant) => ({ participantId: p.id, displayName: p.displayName });
const authorRef = (p: Participant) => ({ ...ref(p), email: p.accountEmail });
const place = ({ page, rect, rects }: Pick<Comment, "page" | "rect" | "rects">) => ({
  page,
  rect,
  rects,
});
const mark = (c: Comment) => ({ kind: c.kind, ...place(c), quote: c.quote });
/** A reviewer's own comment as they work on it, with what the author has of it. */
const guest = (c: Comment, placed: readonly Placement[] = []): typeof C.ShareGuestComment.Type => ({
  ...mark(c),
  body: c.body,
  commentId: c.id,
  clientId: c.clientId,
  version: c.version,
  createdAt: c.createdAt.toISOString(),
  updatedAt: c.updatedAt.toISOString(),
  sentAt: c.sentAt?.toISOString() ?? null,
  // Never sent, or sent with another text.
  pending: c.sentBody !== c.body,
  placements: placed.map((at) => ({ version: at.version, ...place(at) })),
});
/**
 * A comment as the author has it: what the reviewer last sent, and the time of that send. Nothing
 * here says what the reviewer did before or since, or when.
 */
const sentState = (c: Sent): typeof C.ShareCommentState.Type => ({
  ...mark(c),
  body: c.sentBody,
  commentId: c.id,
  participantId: c.participantId,
  version: c.version,
  sentAt: c.sentAt.toISOString(),
  deleted: c.sentDeleted,
});
/**
 * What the next send delivers, among the comments of the table or alias `c`: a comment never sent
 * and not deleted, one sent with another text, and one sent and deleted since. A comment deleted
 * before it was ever sent is gone for both sides.
 */
const unsent = (c: SQL) => sql`(case
  when ${c}.seq is null then ${c}.deleted_at is null
  when ${c}.deleted_at is null then ${c}.body <> ${c}.sent_body
  else not ${c}.sent_deleted end)`;
const commentsTable = sql.raw("relay_share_comments");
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
/**
 * A change to who a participant is, recorded for the author at once. The author sees a participant
 * from their first send on, so before it there is nothing to record.
 */
const changed = Effect.fnUntraced(function* (db: Db, p: Participant) {
  return p.seq === null ? {} : { seq: yield* next(db, p.shareId) };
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
  // No sequence number: the author sees a reviewer when they first send.
  yield* db.insert(people).values({
    id: participantId,
    shareId,
    displayName,
    tokenHash: participantToken && (yield* hash(participantToken)),
    accountUserId: session?.userId ?? null,
    accountEmail: session?.email ?? null,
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
      .set({ displayName, ...(yield* changed(db, p)) })
      .where(one(p));
  return json({ participantId: p.id, displayName } satisfies typeof C.ShareParticipantRef.Type);
});

/**
 * Moves every comment of one participant to another of the same share and removes the first.
 * Deleted comments move too, so their client ids stay taken, and a client id the other
 * participant already uses is replaced. Comments the author has get new sequence numbers, in
 * their old order; the others move without a trace.
 */
const fold = Effect.fnUntraced(function* (db: Db, from: Participant, into: Participant) {
  const [moving] = yield* db
    .select({ n: count(), sent: count(comments.seq) })
    .from(comments)
    .where(ownedBy(from));
  const { n: size, sent } = moving!;
  if (size > 0) {
    // A move adds to the participant like new comments would. Without the limit, a guest filled
    // and handed over again and again would put any number of rows on one share.
    const [held] = yield* db.select({ n: count() }).from(comments).where(ownedBy(into));
    if (held!.n + size > limits.commentsPerParticipant) return yield* fail("quota_exceeded");
    const before = sent > 0 ? (yield* next(db, from.shareId, sent)) - sent : 0;
    yield* db.execute(sql`
      update relay_share_comments as c
      set participant_id = ${into.id},
          seq = case when c.seq is not null then ${before}::bigint + moved.nth end,
          client_id = case when moved.taken then gen_random_uuid() else c.client_id end
      from (
        select g.id,
          row_number() over (order by g.seq) as nth,
          exists (
            select 1 from relay_share_comments o
            where o.participant_id = ${into.id} and o.client_id = g.client_id
          ) as taken
        from relay_share_comments g
        where g.share_id = ${from.shareId} and g.participant_id = ${from.id}
      ) moved
      where c.id = moved.id`);
  }
  yield* db.delete(people).where(one(from));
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
  if (own && (own.seq !== null || guest.seq === null)) {
    // The guest's comments move to the account's participant. The author gets again the ones
    // the guest had sent, on a participant they have: a guest who sent is not moved to one
    // they have not.
    yield* fold(db, guest, own);
    return answer(own);
  }
  // The author has the guest and not the account's participant, and nothing may tell them
  // there was one. So the guest stays, and the account's comments, none of them sent, move to
  // it: the author sees a guest who signed in.
  if (own) yield* fold(db, own, guest);
  // The guest becomes the account's participant: its token ends, and an author who has seen
  // the guest sees the address.
  yield* db
    .update(people)
    .set({
      tokenHash: null,
      accountUserId: session.userId,
      accountEmail: session.email,
      ...(yield* changed(db, guest)),
    })
    .where(one(guest));
  return answer(guest);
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
    unsentDeletions: 0,
    next: null,
  } satisfies typeof C.ShareGuestCommentsResponse.Type);
});

const placementsOf = (db: Db, commentIds: readonly string[]) =>
  db
    .select()
    .from(placements)
    .where(inArray(placements.commentId, [...commentIds]))
    .orderBy(placements.commentId, placements.version);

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
  const page = rows.slice(0, limit);
  const placed = new Map<string, Placement[]>();
  if (page.length)
    for (const at of yield* placementsOf(
      db,
      page.map((c) => c.id),
    ))
      placed.set(at.commentId, [...(placed.get(at.commentId) ?? []), at]);
  // Comments the author has that the reviewer deleted since. They are not listed any more.
  const [deletions] = yield* db
    .select({ n: count() })
    .from(comments)
    .where(and(own, isNotNull(comments.deletedAt), unsent(commentsTable)));
  return json({
    participant: ref(p),
    comments: page.map((c) => guest(c, placed.get(c.id))),
    unsentDeletions: deletions!.n,
    next: rows.length > limit ? rows[limit - 1]!.id : null,
  } satisfies typeof C.ShareGuestCommentsResponse.Type);
});

/**
 * Create the comment, or replace the text of the one this participant already saved under
 * `clientId`, or take back its deletion while the author still has it. Either way the comment
 * stays the reviewer's own until they send.
 */
export const putComment = Effect.fnUntraced(function* (
  db: Db,
  p: Participant,
  clientId: string,
  body: unknown,
) {
  if (!uuid(clientId)) return yield* fail("invalid_request");
  const input = yield* decode(C.ShareGuestCommentPut, body);
  const own = ownedBy(p);
  const key = and(own, eq(comments.clientId, clientId));
  const [current] = yield* db.select().from(comments).where(key);
  if (current) {
    // A deletion the author does not have can be taken back: to them the comment was never
    // gone, so it comes back as the same comment. One the author never had, or whose deletion
    // was sent, is gone for good.
    const restored = current.deletedAt !== null;
    if (restored && (!isSent(current) || current.sentDeleted)) return yield* fail("deleted");
    // The mark and its version never change, so only the request's text is read. Saving the
    // stored text again is a retry: it changes nothing.
    yield* textField(input.body, limits.bodyChars, current.kind === "delete");
    const placed = yield* placementsOf(db, [current.id]);
    if (!restored && input.body === current.body) return json(guest(current, placed));
    const [updated] = yield* db
      .update(comments)
      .set({ body: input.body, deletedAt: null, updatedAt: new Date() })
      .where(key)
      .returning();
    return json(guest(updated!, placed));
  }
  yield* textField(input.body, limits.bodyChars, input.kind === "delete");
  yield* textField(input.quote, limits.quoteChars, true);
  if (input.rects.length > limits.rectsPerComment) return yield* fail("too_large");
  if (!validRect(input.rect) || !input.rects.every(validRect))
    return yield* fail("invalid_request");
  // The version the reviewer has open, which need not be the latest.
  const on =
    input.version >= 1 && input.version <= 2147483647
      ? yield* versionOf(db, p.shareId, input.version)
      : null;
  if (!on || input.page < 0 || input.page >= on.pageCount) return yield* fail("invalid_request");
  const [total] = yield* db.select({ n: count() }).from(comments).where(own);
  if (total!.n >= limits.commentsPerParticipant) return yield* fail("quota_exceeded");
  const [created] = yield* db
    .insert(comments)
    .values({ ...input, id: id("cmt"), shareId: p.shareId, participantId: p.id, clientId })
    .returning();
  return json(guest(created!), 201);
});

/**
 * The row stays as a tombstone for its `clientId`, without the reviewer's text. A deletion can be
 * taken back until it is sent (`putComment`); after that, and for a comment the author never had,
 * it is terminal.
 */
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
    // A comment the author never had is gone here and now. One the author has stays with them
    // as it was sent, quote included, until the deletion is sent.
    yield* db
      .update(comments)
      .set({
        body: "",
        ...(current.seq === null ? { quote: "" } : {}),
        deletedAt: now,
        updatedAt: now,
      })
      .where(key);
  }
  return empty();
});

/**
 * Deliver to the author everything of this participant's that the author does not have: new
 * comments, changed text and deletions, at once and under one time. With nothing to deliver it
 * records nothing, so sending again is safe.
 */
export const send = Effect.fnUntraced(function* (db: Db, p: Participant) {
  const [waiting] = yield* db
    .select({ n: count() })
    .from(comments)
    .where(and(ownedBy(p), unsent(commentsTable)));
  const changes = waiting!.n;
  if (changes === 0)
    return json({ sentAt: null, changes } satisfies typeof C.ShareSendResponse.Type);
  const sentAt = new Date().toISOString();
  // The author sees a reviewer from their first send on, before that send's comments.
  const introduce = p.seq === null;
  const last = yield* next(db, p.shareId, changes + (introduce ? 1 : 0));
  if (introduce)
    yield* db
      .update(people)
      .set({ seq: last - changes })
      .where(one(p));
  // In the order of the paper, which says nothing about the order they were written in. A
  // deletion takes the reviewer's words away with it.
  yield* db.execute(sql`
    update relay_share_comments as c
    set seq = ${last - changes}::bigint + waiting.nth,
        sent_body = c.body,
        sent_deleted = c.deleted_at is not null,
        sent_at = ${sentAt}::timestamptz,
        quote = case when c.deleted_at is null then c.quote else '' end
    from (
      select w.id, row_number() over (order by w.version, w.page, w.id) as nth
      from relay_share_comments w
      where w.share_id = ${p.shareId} and w.participant_id = ${p.id} and ${unsent(sql.raw("w"))}
    ) waiting
    where c.id = waiting.id`);
  return json({ sentAt, changes } satisfies typeof C.ShareSendResponse.Type);
});

/**
 * Where comments made on other versions sit in this version's PDF, as the author's Papilot found
 * them. A place given again replaces the one stored.
 */
export const putPlacements = Effect.fnUntraced(function* (
  db: Db,
  shareId: string,
  on: Version | null,
  body: unknown,
) {
  const input = yield* decode(C.SharePlacementsPut, body);
  if (input.placements.length > limits.placementsPerRequest) return yield* fail("too_large");
  if (!on) return yield* fail("invalid_request");
  for (const at of input.placements) {
    if (at.rects.length > limits.rectsPerComment) return yield* fail("too_large");
    if (!validRect(at.rect) || !at.rects.every(validRect) || at.page < 0 || at.page >= on.pageCount)
      return yield* fail("invalid_request");
  }
  const ids = input.placements.map((at) => at.commentId);
  if (ids.length === 0) return empty();
  // Each names a comment of this share once, made on another version. Whether the reviewer has
  // sent or deleted it since does not matter here, so the answer says nothing about it.
  const made = yield* db
    .select({ id: comments.id, version: comments.version })
    .from(comments)
    .where(and(eq(comments.shareId, shareId), inArray(comments.id, ids)));
  if (
    new Set(ids).size !== ids.length ||
    made.length !== ids.length ||
    made.some((c) => c.version === on.version)
  )
    return yield* fail("invalid_request");
  yield* db
    .insert(placements)
    .values(
      input.placements.map((at) => ({
        commentId: at.commentId,
        version: on.version,
        ...place(at),
      })),
    )
    .onConflictDoUpdate({
      target: [placements.commentId, placements.version],
      set: { page: sql`excluded.page`, rect: sql`excluded.rect`, rects: sql`excluded.rects` },
    });
  return empty();
});

// Two indexed scans in the same repeatable-read transaction. Each can contribute
// at most limit + 1 rows to the merged window, including the lookahead row. A row
// has a sequence number once it was sent, so nothing unsent is in either scan.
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
  const window = [
    ...edits.filter(isSent).map((comment) => ({ seq: comment.seq, comment })),
    ...renames.flatMap((participant) =>
      participant.seq === null ? [] : [{ seq: participant.seq, participant }],
    ),
  ]
    .sort((a, b) => a.seq - b.seq)
    .slice(0, limit);
  const ids = [
    ...new Set(window.flatMap((row) => ("comment" in row ? [row.comment.participantId] : []))),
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
      "comment" in row
        ? { type: "comment", seq: row.seq, comment: sentState(row.comment) }
        : { type: "participant", seq: row.seq, participant: authorRef(row.participant) },
    ),
    participants: names.map(authorRef),
    cursor: window.at(-1)?.seq ?? after,
    more: edits.length + renames.length > limit,
  } satisfies typeof C.ShareChangesResponse.Type);
});
