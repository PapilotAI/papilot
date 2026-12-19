// JSON shapes of the share-link HTTP API (docs/share-links.md). The local
// server (author side) and the reviewer viewer import these; infra/relay
// declares matching Effect Schemas and checks them against
// tests/fixtures/share-contract/*.json.

export type ShareStatus = 'active' | 'revoked' | 'expired';
/** [x0, y0, x1, y1], same convention as Annotation.rect: finite, 0 ≤ x0 ≤ x1 ≤ 1, 0 ≤ y0 ≤ y1 ≤ 1. */
export type ShareRect = [number, number, number, number];
/** null is a plain comment, as on Annotation.kind. */
export type ShareCommentKind = 'delete' | 'point' | null;
export type ShareSnapshotStatus = 'pending' | 'ready' | 'failed';

export type ShareErrorCode =
  | 'not_found' | 'revoked' | 'expired' | 'closed' | 'invalid_request' | 'too_large' | 'not_pdf'
  | 'hash_mismatch' | 'quota_exceeded' | 'rate_limited' | 'revision_conflict' | 'deleted'
  | 'stale_snapshot' | 'upload_conflict';
/** Share Worker error envelope. `current` carries the stored comment on revision_conflict. */
export interface ShareError { error: string; code: ShareErrorCode; current?: ShareGuestComment }

// Relay (account): POST /v1/client/shares
export interface ShareCreateRequest { title: string; authorName?: string; expiresInDays?: number }
export interface ShareCreateResponse { shareId: string; authorKey: string; linkToken: string; shareOrigin: string; linkUrl: string; directLinkUrl: string; expiresAt: string }
// Relay (account): GET /v1/client/shares
export interface ShareAccountSummary { shareId: string; title: string; status: ShareStatus; createdAt: string; expiresAt: string; participantCount: number; commentCount: number }
export interface ShareAccountListResponse { shares: ShareAccountSummary[] }

// Share Worker author API (Authorization: Bearer <authorKey>)
export interface ShareSnapshotReserveRequest { uploadId: string; byteSize: number; sha256: string; pageCount: number }
export interface ShareSnapshotReserveResponse { snapshotId: string; uploadId: string; version: number; status: ShareSnapshotStatus }
export interface ShareSnapshotUploadResponse { snapshotId: string; uploadId: string; version: number; status: 'ready'; byteSize: number; sha256: string }
export interface ShareAuthorSnapshot { snapshotId: string; uploadId: string; version: number; status: ShareSnapshotStatus; byteSize: number; sha256: string; pageCount: number; createdAt: string }
export interface ShareAuthorParticipant { participantId: string; displayName: string; commentCount: number; lastSeenAt: string }
export interface ShareAuthorView {
  shareId: string; title: string; authorName: string | null; status: ShareStatus; acceptingComments: boolean;
  createdAt: string; expiresAt: string; snapshots: ShareAuthorSnapshot[]; participants: ShareAuthorParticipant[];
}
export interface ShareAuthorPatch { title?: string; authorName?: string | null; acceptingComments?: boolean; expiresAt?: string }
export interface ShareCommentState {
  commentId: string; snapshotId: string; participantId: string; kind: ShareCommentKind;
  page: number; rect: ShareRect; rects: ShareRect[]; quote: string; body: string; revision: number;
  createdAt: string; updatedAt: string; deletedAt: string | null;
}
export interface ShareParticipantRef { participantId: string; displayName: string }
export type ShareChange =
  | { type: 'comment'; seq: number; comment: ShareCommentState }
  | { type: 'participant'; seq: number; participant: ShareParticipantRef };
export interface ShareChangesResponse { changes: ShareChange[]; participants: ShareParticipantRef[]; cursor: number; more: boolean }
export interface ShareRotateLinkResponse { linkToken: string; linkUrl: string; directLinkUrl: string }

// Share Worker guest API (headers: X-Share-Token, X-Participant-Token)
export interface ShareGuestSnapshot { snapshotId: string; version: number; byteSize: number; pageCount: number; createdAt: string }
export interface ShareGuestView { shareId: string; title: string; authorName: string | null; status: ShareStatus; acceptingComments: boolean; expiresAt: string; snapshot: ShareGuestSnapshot | null }
export interface ShareParticipantCreateRequest { displayName: string }
export interface ShareParticipantCreateResponse { participantId: string; participantToken: string; displayName: string }
export interface ShareGuestComment {
  commentId: string; clientId: string; snapshotId: string; kind: ShareCommentKind;
  page: number; rect: ShareRect; rects: ShareRect[]; quote: string; body: string; revision: number;
  createdAt: string; updatedAt: string;
}
export interface ShareGuestCommentsResponse { comments: ShareGuestComment[]; next: string | null }
export interface ShareGuestCommentCreate { snapshotId: string; kind: ShareCommentKind; page: number; rect: ShareRect; rects: ShareRect[]; quote: string; body: string }
export interface ShareGuestCommentEdit { body: string; baseRevision: number }

export const SHARE_HEADER_LINK = 'X-Share-Token';
export const SHARE_HEADER_PARTICIPANT = 'X-Participant-Token';
export const SHARE_STORAGE_PREFIX = 'papilot-share:';
export const SHARE_LIMITS = {
  pdfBytes: 95 * 1024 * 1024,
  jsonBodyBytes: 64 * 1024,
  titleChars: 200,
  authorNameChars: 120,
  displayNameChars: 80,
  quoteChars: 4000,
  bodyChars: 10000,
  rectsPerComment: 64,
  commentsPerParticipant: 2000,
  participantsPerShare: 200,
  snapshotsPerShare: 20,
  sharesPerAccount: 50,
  expiresInDays: { min: 1, max: 90, default: 30 },
  pageSize: 500,
  retentionDays: 30,
} as const;
