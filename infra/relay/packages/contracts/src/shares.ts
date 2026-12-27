// Effect Schemas for the JSON shapes in src/share-contract.ts (root package):
// one schema per exported type there, under the same name.
import * as S from "effect/Schema";

const str = S.String;
const int = S.Int;

export const ShareStatus = S.Literals(["active", "revoked", "expired"]);
export const ShareRect = S.Tuple([S.Finite, S.Finite, S.Finite, S.Finite]);
export const ShareCommentKind = S.NullOr(S.Literals(["delete", "point"]));
export const ShareErrorCode = S.Literals([
  "not_found",
  "revoked",
  "expired",
  "invalid_request",
  "too_large",
  "not_pdf",
  "hash_mismatch",
  "quota_exceeded",
  "rate_limited",
  "deleted",
  "upload_conflict",
]);
export const ShareError = S.Struct({ error: str, code: ShareErrorCode });

export const ShareCreateRequest = S.Struct({
  title: str,
  authorName: S.optionalKey(str),
  expiresInDays: S.optionalKey(int),
});
export const ShareCreateResponse = S.Struct({
  shareId: str,
  authorKey: str,
  shareOrigin: str,
  linkUrl: str,
  expiresAt: str,
});

export const SharePdf = S.Struct({ byteSize: int, sha256: str, pageCount: int });
const participant = { participantId: str, displayName: str };
export const ShareParticipantRef = S.Struct(participant);
export const ShareAuthorParticipant = S.Struct({
  ...participant,
  commentCount: int,
  lastSeenAt: str,
});
const share = { shareId: str, title: str, authorName: S.NullOr(str), expiresAt: str };
export const ShareAuthorView = S.Struct({
  ...share,
  status: ShareStatus,
  createdAt: str,
  pdf: S.NullOr(SharePdf),
  participants: S.Array(ShareAuthorParticipant),
});
const mark = {
  kind: ShareCommentKind,
  page: int,
  rect: ShareRect,
  rects: S.Array(ShareRect),
  quote: str,
  body: str,
};
export const ShareMark = S.Struct(mark);
const comment = { ...mark, commentId: str, createdAt: str, updatedAt: str };
export const ShareCommentState = S.Struct({
  ...comment,
  participantId: str,
  deletedAt: S.NullOr(str),
});
export const ShareChange = S.Union([
  S.Struct({ type: S.Literal("comment"), seq: int, comment: ShareCommentState }),
  S.Struct({ type: S.Literal("participant"), seq: int, participant: ShareParticipantRef }),
]);
export const ShareChangesResponse = S.Struct({
  changes: S.Array(ShareChange),
  participants: S.Array(ShareParticipantRef),
  cursor: int,
  more: S.Boolean,
});

export const ShareGuestView = S.Struct({
  ...share,
  pdf: S.NullOr(S.Struct({ byteSize: int, pageCount: int })),
});
export const ShareParticipantCreateRequest = S.Struct({ displayName: str });
export const ShareParticipantCreateResponse = S.Struct({ ...participant, participantToken: str });
export const ShareGuestCommentPut = ShareMark;
export const ShareGuestComment = S.Struct({ ...comment, clientId: str });
export const ShareGuestCommentsResponse = S.Struct({
  participant: ShareParticipantRef,
  comments: S.Array(ShareGuestComment),
  next: S.NullOr(str),
});
