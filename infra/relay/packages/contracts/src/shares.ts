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
  "signed_out",
  "sign_in_failed",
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
export const ShareVersion = S.Struct({ version: int, createdAt: str, pdf: S.NullOr(SharePdf) });
const participant = { participantId: str, displayName: str };
export const ShareParticipantRef = S.Struct(participant);
const authorParticipant = { ...participant, email: S.NullOr(str) };
export const ShareAuthorParticipantRef = S.Struct(authorParticipant);
export const ShareAuthorParticipant = S.Struct({ ...authorParticipant, commentCount: int });
const share = { shareId: str, title: str, authorName: S.NullOr(str), expiresAt: str };
export const ShareAuthorView = S.Struct({
  ...share,
  status: ShareStatus,
  createdAt: str,
  versions: S.Array(ShareVersion),
  participants: S.Array(ShareAuthorParticipant),
});
const place = { page: int, rect: ShareRect, rects: S.Array(ShareRect) };
export const SharePlace = S.Struct(place);
const mark = { kind: ShareCommentKind, ...place, quote: str, body: str };
export const ShareMark = S.Struct(mark);
export const ShareCommentState = S.Struct({
  ...mark,
  commentId: str,
  participantId: str,
  version: int,
  sentAt: str,
  deleted: S.Boolean,
});
export const SharePlacement = S.Struct({ ...place, commentId: str });
export const SharePlacementsPut = S.Struct({ placements: S.Array(SharePlacement) });
export const ShareChange = S.Union([
  S.Struct({ type: S.Literal("comment"), seq: int, comment: ShareCommentState }),
  S.Struct({ type: S.Literal("participant"), seq: int, participant: ShareAuthorParticipantRef }),
]);
export const ShareChangesResponse = S.Struct({
  changes: S.Array(ShareChange),
  participants: S.Array(ShareAuthorParticipantRef),
  cursor: int,
  more: S.Boolean,
});

export const ShareGuestVersion = S.Struct({
  version: int,
  createdAt: str,
  pdf: S.NullOr(S.Struct({ byteSize: int, pageCount: int })),
});
export const ShareGuestView = S.Struct({ ...share, versions: S.Array(ShareGuestVersion) });
export const ShareParticipantCreateRequest = S.Struct({ displayName: str });
export const ShareParticipantCreateResponse = S.Struct({
  ...participant,
  participantToken: S.optionalKey(str),
});
export const ShareParticipantClaimResponse = S.Struct({
  participant: S.NullOr(ShareParticipantRef),
});
export const ShareGuestCommentPut = S.Struct({ ...mark, version: int });
export const ShareGuestPlacement = S.Struct({ ...place, version: int });
export const ShareGuestComment = S.Struct({
  ...mark,
  commentId: str,
  clientId: str,
  version: int,
  createdAt: str,
  updatedAt: str,
  sentAt: S.NullOr(str),
  pending: S.Boolean,
  placements: S.Array(ShareGuestPlacement),
});
export const ShareGuestCommentsResponse = S.Struct({
  participant: S.NullOr(ShareParticipantRef),
  comments: S.Array(ShareGuestComment),
  unsentDeletions: int,
  next: S.NullOr(str),
});
export const ShareSendResponse = S.Struct({ sentAt: S.NullOr(str), changes: int });

export const ShareSignIn = S.Struct({ authorizeUrl: str, clientId: str, scope: str });
export const ShareAccount = S.Struct({ name: str, email: S.NullOr(str) });
export const ShareAccountView = S.Struct({
  signIn: S.NullOr(ShareSignIn),
  account: S.NullOr(ShareAccount),
});
export const ShareSessionCreateRequest = S.Struct({ code: str, verifier: str });
export const ShareSessionCreateResponse = S.Struct({ sessionToken: str, account: ShareAccount });
