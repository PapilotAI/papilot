import * as S from "effect/Schema";

const str = S.String;
const int = S.Int;
const status = S.Literals(["active", "revoked", "expired"]);
const snapshotStatus = S.Literals(["pending", "ready", "failed"]);
const link = { linkToken: str, linkUrl: str, directLinkUrl: str };
export const ShareRotateLinkResponse = S.Struct(link);
export const ShareCreateRequest = S.Struct({
  title: str,
  authorName: S.optionalKey(str),
  expiresInDays: S.optionalKey(int),
});
export const ShareCreateResponse = S.Struct({
  ...link,
  shareId: str,
  authorKey: str,
  shareOrigin: str,
  expiresAt: str,
});
const summary = { shareId: str, title: str, status, expiresAt: str };
export const ShareAccountSummary = S.Struct({
  ...summary,
  createdAt: str,
  participantCount: int,
  commentCount: int,
});
export const ShareAccountListResponse = S.Struct({ shares: S.Array(ShareAccountSummary) });
const reservation = { snapshotId: str, uploadId: str, version: int, status: snapshotStatus };
const metadata = { byteSize: int, sha256: str };
export const ShareSnapshotReserveRequest = S.Struct({ uploadId: str, ...metadata, pageCount: int });
export const ShareSnapshotReserveResponse = S.Struct(reservation);
export const ShareSnapshotUploadResponse = S.Struct({
  ...reservation,
  ...metadata,
  status: S.Literal("ready"),
});
export const ShareAuthorSnapshot = S.Struct({
  ...reservation,
  ...metadata,
  pageCount: int,
  createdAt: str,
});
const participant = { participantId: str, displayName: str };
export const ShareParticipantRef = S.Struct(participant);
export const ShareAuthorParticipant = S.Struct({
  ...participant,
  commentCount: int,
  lastSeenAt: str,
});
const view = { ...summary, authorName: S.NullOr(str), acceptingComments: S.Boolean };
export const ShareAuthorView = S.Struct({
  ...view,
  createdAt: str,
  snapshots: S.Array(ShareAuthorSnapshot),
  participants: S.Array(ShareAuthorParticipant),
});
export const ShareAuthorPatch = S.Struct({
  title: S.optionalKey(str),
  authorName: S.optionalKey(S.NullOr(str)),
  acceptingComments: S.optionalKey(S.Boolean),
  expiresAt: S.optionalKey(str),
});
export const ShareGuestSnapshot = S.Struct({
  snapshotId: str,
  version: int,
  byteSize: int,
  pageCount: int,
  createdAt: str,
});
export const ShareGuestView = S.Struct({ ...view, snapshot: S.NullOr(ShareGuestSnapshot) });
export const ShareParticipantCreateRequest = S.Struct({ displayName: str });
export const ShareParticipantCreateResponse = S.Struct({ ...participant, participantToken: str });
export const ShareRect = S.Tuple([S.Finite, S.Finite, S.Finite, S.Finite]);
const mark = {
  snapshotId: str,
  kind: S.NullOr(S.Literals(["delete", "point"])),
  page: int,
  rect: ShareRect,
  rects: S.Array(ShareRect),
  quote: str,
  body: str,
};
export const ShareGuestCommentCreate = S.Struct(mark);
export const ShareGuestCommentEdit = S.Struct({ body: str, baseRevision: int });
const comment = { ...mark, commentId: str, revision: int, createdAt: str, updatedAt: str };
export const ShareGuestComment = S.Struct({ ...comment, clientId: str });
export const ShareGuestCommentsResponse = S.Struct({
  comments: S.Array(ShareGuestComment),
  next: S.NullOr(str),
});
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
export const ShareError = S.Struct({
  error: str,
  current: S.optionalKey(ShareGuestComment),
  code: S.Literals([
    "not_found",
    "revoked",
    "expired",
    "closed",
    "invalid_request",
    "too_large",
    "not_pdf",
    "hash_mismatch",
    "quota_exceeded",
    "rate_limited",
    "revision_conflict",
    "deleted",
    "stale_snapshot",
    "upload_conflict",
  ]),
});
