import { and, count, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { SHARE_LIMITS as limits } from "../../../../src/share-contract.ts";
import { ShareCreateRequest } from "../../packages/contracts/src/shares.ts";
import {
  relayShares as shares,
  relayAccountDeletions,
  relayShareComments as comments,
  relayShareParticipants as participants,
  relayShareGc,
  relayShareSnapshots as snapshots,
} from "../persistence/schema.ts";
import {
  day,
  decode,
  fail,
  hash,
  id,
  purgeTime,
  readBody,
  secret,
  status,
  textField,
  urls,
  type Db,
  type Origins,
  type Share,
  type Transaction,
} from "./core.ts";

const lockOwner = (db: Db, owner: string) =>
  db.execute(sql`select pg_advisory_xact_lock(7219, hashtext(${owner}))`);

// Lock shares before collecting keys. A concurrent reservation must either finish
// before this SELECT or find the share gone when it acquires its row lock.
export const deleteAccountShares = Effect.fnUntraced(function* (db: Db, owner: string) {
  yield* lockOwner(db, owner);
  yield* db.execute(
    sql`select id from ${shares} where owner_user_id = ${owner} order by id for update`,
  );
  yield* db.execute(sql`insert into ${relayShareGc} (object_key, reason)
    select object_key, 'account' from ${snapshots} where share_id in
      (select id from ${shares} where owner_user_id = ${owner})
    on conflict do nothing`);
  yield* db.delete(shares).where(eq(shares.ownerUserId, owner));
});

export const revoke = (db: Db, share: Share, now: Date) =>
  db
    .update(shares)
    .set({
      status: "revoked",
      revokedAt: now,
      updatedAt: now,
      purgeAfter: purgeTime(now),
    })
    .where(eq(shares.id, share.id));

export function accounts(transaction: Transaction, origins: Origins) {
  const create = Effect.fnUntraced(function* (owner: string, request: Request) {
    const input = yield* decode(ShareCreateRequest, yield* readBody(request));
    yield* textField(input.title, limits.titleChars);
    if (input.authorName !== undefined) yield* textField(input.authorName, limits.authorNameChars);
    const days = input.expiresInDays ?? limits.expiresInDays.default;
    if (days < limits.expiresInDays.min || days > limits.expiresInDays.max)
      return yield* fail("invalid_request");
    const authorKey = secret();
    const linkToken = secret(16);
    const authorKeyHash = yield* hash(authorKey);
    const linkTokenHash = yield* hash(linkToken);
    return yield* transaction((db) =>
      Effect.gen(function* () {
        yield* lockOwner(db, owner);
        const [deletion] = yield* db
          .select()
          .from(relayAccountDeletions)
          .where(eq(relayAccountDeletions.userId, owner));
        if (deletion) return yield* fail("closed");
        const [total] = yield* db
          .select({ n: count() })
          .from(shares)
          .where(eq(shares.ownerUserId, owner));
        if (total!.n >= limits.sharesPerAccount) return yield* fail("quota_exceeded");
        const shareId = id("shr");
        const expiresAt = new Date(Date.now() + day * days);
        yield* db.insert(shares).values({
          id: shareId,
          ownerUserId: owner,
          title: input.title,
          authorName: input.authorName ?? null,
          expiresAt,
          purgeAfter: purgeTime(expiresAt),
          authorKeyHash,
          linkTokenHash,
        });
        return {
          shareId,
          authorKey,
          ...urls(origins, linkToken),
          shareOrigin: origins.shareOrigin,
          expiresAt: expiresAt.toISOString(),
        };
      }),
    );
  });
  const list = (owner: string) =>
    transaction((db) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select()
          .from(shares)
          .where(eq(shares.ownerUserId, owner))
          .orderBy(desc(shares.createdAt));
        // Grouped rather than correlated: Drizzle leaves a column of the outer
        // table unqualified in a subquery, where it names the inner table's column.
        const owned = rows.map((share) => share.id);
        const tally = (rows: readonly { shareId: string; n: number }[]) =>
          new Map(rows.map(({ shareId, n }) => [shareId, n]));
        const people = owned.length
          ? tally(
              yield* db
                .select({ shareId: participants.shareId, n: count() })
                .from(participants)
                .where(inArray(participants.shareId, owned))
                .groupBy(participants.shareId),
            )
          : new Map<string, number>();
        const written = owned.length
          ? tally(
              yield* db
                .select({ shareId: comments.shareId, n: count() })
                .from(comments)
                .where(and(inArray(comments.shareId, owned), isNull(comments.deletedAt)))
                .groupBy(comments.shareId),
            )
          : new Map<string, number>();
        const now = new Date();
        return {
          shares: rows.map((share) => ({
            shareId: share.id,
            title: share.title,
            status: status(share, now),
            createdAt: share.createdAt.toISOString(),
            expiresAt: share.expiresAt.toISOString(),
            participantCount: people.get(share.id) ?? 0,
            commentCount: written.get(share.id) ?? 0,
          })),
        };
      }),
    );
  const remove = (owner: string, shareId: string) =>
    transaction((db) =>
      Effect.gen(function* () {
        const [share] = yield* db
          .select()
          .from(shares)
          .where(and(eq(shares.id, shareId), eq(shares.ownerUserId, owner)))
          .for("update");
        if (!share) return yield* fail("not_found");
        const now = new Date();
        if (status(share, now) === "active") yield* revoke(db, share, now);
      }),
    );
  return { create, list, remove };
}

export class ShareAccounts extends Context.Service<ShareAccounts, ReturnType<typeof accounts>>()(
  "papilot-relay/ShareAccounts",
) {}
