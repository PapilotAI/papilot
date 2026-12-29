import { eq, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { SHARE_LIMITS as limits } from "../../../../src/share-contract.ts";
import * as C from "../../packages/contracts/src/shares.ts";
import { relayShares as shares, relayAccountDeletions } from "../persistence/schema.ts";
import {
  day,
  decode,
  fail,
  hash,
  id,
  purgeTime,
  readBody,
  secret,
  textField,
  type Db,
  type Share,
  type Transaction,
} from "./core.ts";
import { deleteShares } from "./objects.ts";
import { deleteAccountSessions } from "./sessions.ts";

/** Share creation is refused while the account is being deleted. */
export class AccountPendingDeletion extends Data.TaggedError("ShareAccountPendingDeletion") {}

const lockOwner = (db: Db, owner: string) =>
  db.execute(sql`select pg_advisory_xact_lock(7219, hashtext(${owner}))`);

/**
 * Everything the share service holds for an account. As an author, its shares.
 * As a reviewer, its sign-ins, and its name on other people's shares: those
 * participants lose the account and its address, and keep their comments.
 */
export const deleteAccountShares = Effect.fnUntraced(function* (db: Db, owner: string) {
  yield* lockOwner(db, owner);
  yield* deleteShares(db, eq(shares.ownerUserId, owner), "account");
  yield* deleteAccountSessions(db, owner);
  // Taking a share's next sequence number locks its row, as every change to a
  // participant does, so the author's next pull shows the reviewer without an address.
  yield* db.execute(sql`
    with numbered as (
      update relay_shares set next_seq = next_seq + 1
      where id in (
        select share_id from relay_share_participants where account_user_id = ${owner}
      )
      returning id, next_seq
    )
    update relay_share_participants as p
    set account_user_id = null, account_email = null, seq = numbered.next_seq
    from numbered
    where p.share_id = numbered.id and p.account_user_id = ${owner}`);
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

export function accounts(transaction: Transaction, shareOrigin: string) {
  const create = Effect.fnUntraced(function* (owner: string, request: Request) {
    const input = yield* decode(C.ShareCreateRequest, yield* readBody(request));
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
        if (deletion) return yield* new AccountPendingDeletion();
        // A share still waiting for its PDF, as the new one will be, counts as the largest PDF allowed.
        const [stored] = yield* db
          .select({
            bytes: sql`coalesce(sum(case
              when ${shares.byteSize} is not null then ${shares.byteSize}
              when ${shares.status} = 'active' and ${shares.expiresAt} > now() then ${limits.pdfBytes}
              else 0 end), 0)`.mapWith(Number),
          })
          .from(shares)
          .where(eq(shares.ownerUserId, owner));
        if (stored!.bytes + limits.pdfBytes > limits.storedBytesPerAccount)
          return yield* fail("quota_exceeded");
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
          shareOrigin,
          linkUrl: shareOrigin + "/#" + linkToken,
          expiresAt: expiresAt.toISOString(),
        } satisfies typeof C.ShareCreateResponse.Type;
      }),
    );
  });
  return { create };
}

export class ShareAccounts extends Context.Service<ShareAccounts, ReturnType<typeof accounts>>()(
  "papilot-relay/ShareAccounts",
) {}
