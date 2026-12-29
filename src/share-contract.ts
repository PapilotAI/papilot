// JSON shapes of the share-link HTTP API (docs/share-links.md). The local
// server (author side) and the reviewer viewer import these; infra/relay
// declares matching Effect Schemas and checks them against
// tests/fixtures/share-contract/*.json.

export type ShareStatus = 'active' | 'revoked' | 'expired';
/** [x0, y0, x1, y1], same convention as Annotation.rect: finite, 0 ≤ x0 ≤ x1 ≤ 1, 0 ≤ y0 ≤ y1 ≤ 1. */
export type ShareRect = [number, number, number, number];
/** null is a plain comment, as on Annotation.kind. */
export type ShareCommentKind = 'delete' | 'point' | null;

export type ShareErrorCode =
  | 'not_found' | 'revoked' | 'expired' | 'invalid_request' | 'too_large' | 'not_pdf'
  | 'hash_mismatch' | 'quota_exceeded' | 'rate_limited' | 'deleted' | 'upload_conflict'
  | 'signed_out' | 'sign_in_failed';
/** Share Worker error envelope. */
export interface ShareError { error: string; code: ShareErrorCode }

// Relay (account): POST /v1/client/shares
export interface ShareCreateRequest { title: string; authorName?: string; expiresInDays?: number }
/** `linkUrl` is `<shareOrigin>/#<linkToken>`: the only place the link token appears. */
export interface ShareCreateResponse { shareId: string; authorKey: string; shareOrigin: string; linkUrl: string; expiresAt: string }

// Share Worker author API (Authorization: Bearer <authorKey>)
/** A PDF as stored. */
export interface SharePdf { byteSize: number; sha256: string; pageCount: number }
/**
 * One version of the share's PDF. Versions are numbered from 1 in the order the author uploaded them, and a number
 * never changes. `pdf` is null once the service no longer keeps the file: a later version replaced it while it had
 * no comment.
 */
export interface ShareVersion { version: number; createdAt: string; pdf: SharePdf | null }
/** A reviewer as the author sees them. `email` is the verified address of the account they signed in with; null for a reviewer who did not sign in. */
export interface ShareAuthorParticipantRef { participantId: string; displayName: string; email: string | null }
/** `commentCount` counts what the reviewer has sent and not taken back. Nothing here says when the reviewer was at work. */
export interface ShareAuthorParticipant extends ShareAuthorParticipantRef { commentCount: number }
/** `versions` is empty until the first upload has finished. `participants` are the reviewers who have sent comments. */
export interface ShareAuthorView {
  shareId: string; title: string; authorName: string | null; status: ShareStatus;
  createdAt: string; expiresAt: string; versions: ShareVersion[]; participants: ShareAuthorParticipant[];
}
/** A mark on the PDF with its comment. The mark is set when the comment is created; only `body` changes afterwards. */
export interface ShareMark { kind: ShareCommentKind; page: number; rect: ShareRect; rects: ShareRect[]; quote: string; body: string }
/** Where a mark sits on a page: the geometry of a ShareMark, in the PDF of one version. */
export interface SharePlace { page: number; rect: ShareRect; rects: ShareRect[] }
/**
 * A comment as the author has it: what the reviewer last sent. `version` is the version its mark was made on.
 * `sentAt` is when that send happened, the only time the author learns. `deleted`: the reviewer took the comment
 * back and sent that; `body` and `quote` are then empty.
 */
export interface ShareCommentState extends ShareMark { commentId: string; participantId: string; version: number; sentAt: string; deleted: boolean }
/** PUT …/versions/:version/placements: where comments made on other versions sit in this version's PDF. */
export interface SharePlacement extends SharePlace { commentId: string }
export interface SharePlacementsPut { placements: SharePlacement[] }
export interface ShareParticipantRef { participantId: string; displayName: string }
/** A comment change can name another participant than before: signing in moved the comment to the reviewer's account. */
export type ShareChange =
  | { type: 'comment'; seq: number; comment: ShareCommentState }
  | { type: 'participant'; seq: number; participant: ShareAuthorParticipantRef };
export interface ShareChangesResponse { changes: ShareChange[]; participants: ShareAuthorParticipantRef[]; cursor: number; more: boolean }

// Share Worker guest API (headers: X-Share-Token, and X-Participant-Token or X-Account-Session)
/** A version as a reviewer sees it. `pdf` is null for a version whose file is no longer kept: it cannot be opened. */
export interface ShareGuestVersion { version: number; createdAt: string; pdf: { byteSize: number; pageCount: number } | null }
/** `versions` is empty until the author's first upload has finished; the last one is the latest. An ended share answers `revoked` or `expired` instead. */
export interface ShareGuestView { shareId: string; title: string; authorName: string | null; expiresAt: string; versions: ShareGuestVersion[] }
export interface ShareParticipantCreateRequest { displayName: string }
/** `participantToken` is absent for a signed-in reviewer: their account session is what opens their comments. */
export interface ShareParticipantCreateResponse { participantId: string; participantToken?: string; displayName: string }
/** POST /api/s/participants/claim: who the signed-in account is on this share, after taking over the browser's guest reviewer. null: it has not commented here. */
export interface ShareParticipantClaimResponse { participant: ShareParticipantRef | null }
/**
 * Body of PUT /api/s/comments/:clientId: creates the comment, or replaces the text of the one that exists.
 * `version` is the version of the PDF the mark was made on; like the mark, it is set once.
 */
export interface ShareGuestCommentPut extends ShareMark { version: number }
/** Where a comment made on another version sits in `version`, as the author's Papilot placed it. */
export interface ShareGuestPlacement extends SharePlace { version: number }
/**
 * A reviewer's own comment as they work on it. The author has nothing of it until the reviewer sends:
 * `sentAt` is when the author last received this comment (null: never), and `pending` says that what the reviewer
 * has now is not what the author has (a comment never sent, or changed since).
 */
export interface ShareGuestComment extends ShareMark {
  commentId: string; clientId: string; version: number; createdAt: string; updatedAt: string;
  sentAt: string | null; pending: boolean; placements: ShareGuestPlacement[];
}
/**
 * The reviewer's own comments, with the name the server has for them now. `participant` is null for a signed-in
 * account that has not commented on this share. `unsentDeletions` counts comments the author has that the reviewer
 * deleted since: they are no longer listed, and the author keeps them until the next send.
 */
export interface ShareGuestCommentsResponse { participant: ShareParticipantRef | null; comments: ShareGuestComment[]; unsentDeletions: number; next: string | null }
/** POST /api/s/send: everything the reviewer has that the author has not is delivered at once. `changes` counts it (new, changed and deleted comments); `sentAt` is null when there was nothing to send. */
export interface ShareSendResponse { sentAt: string | null; changes: number }

// Share Worker account API (header: X-Account-Session). Signing in is optional and never needed to comment.
/** Where the viewer sends the reviewer to sign in: OAuth 2.0 authorization code with PKCE (S256), as a public client. */
export interface ShareSignIn { authorizeUrl: string; clientId: string; scope: string }
/** `email` is null when the identity provider has not verified one. */
export interface ShareAccount { name: string; email: string | null }
/** GET /api/account. `signIn` is null where the service offers no sign-in; `account` is null without a live session. */
export interface ShareAccountView { signIn: ShareSignIn | null; account: ShareAccount | null }
/** POST /api/account/session: the code the identity provider returned and the PKCE verifier it was requested with. */
export interface ShareSessionCreateRequest { code: string; verifier: string }
export interface ShareSessionCreateResponse { sessionToken: string; account: ShareAccount }

/**
 * A reviewer's display name as it is stored and shown: one line, without
 * control characters, zero-width spacing or direction controls, which could
 * hide a name or reorder the text around it. Joiners stay: emoji sequences and
 * some scripts need them. With `limit`, the name is cut to that many
 * characters. '' when nothing visible is left.
 */
export function shareDisplayName(value: string, limit = Infinity): string {
  const line = value.replace(/[\u061C\u200B\u200E\u200F\u2060\uFEFF\u202A-\u202E\u2066-\u2069]/g, '').replace(/[\p{Cc}\s]+/gu, ' ').trim();
  const name = Array.from(line).slice(0, limit).join('').trim();
  // Fillers and other default-ignorable characters draw nothing, and neither does the blank braille pattern.
  return /[^\p{Cc}\p{Cf}\p{Z}\p{M}\p{DI}\u2800]/u.test(name) ? name : '';
}

/**
 * An account's email address as it is stored and shown: one token with a single `@`, without spaces, control
 * characters or invisible ones, which could make one address read as another. '' for anything else.
 */
export function shareEmail(value: unknown): string {
  const email = typeof value === 'string' ? value.trim() : '';
  return email.length <= SHARE_LIMITS.emailChars && /^[^\s@\p{Cc}\p{Cf}]+@[^\s@\p{Cc}\p{Cf}]+$/u.test(email) ? email : '';
}

/** The author id a reviewer's notes carry in the paper. Their avatar's color follows it, so it is the same on both sides. */
export const shareAuthorId = (shareId: string, participantId: string) => `share:${shareId}:${participantId}`;

export const SHARE_HEADER_LINK = 'X-Share-Token';
export const SHARE_HEADER_PARTICIPANT = 'X-Participant-Token';
export const SHARE_HEADER_ACCOUNT = 'X-Account-Session';
/** What the viewer asks the identity provider for: who the reviewer is, and nothing that outlives the sign-in. */
export const SHARE_SIGN_IN_SCOPE = 'openid profile email';
/** Sent with a version's PDF upload: its SHA-256 (hex) and page count. */
export const SHARE_HEADER_PDF_SHA256 = 'X-Pdf-Sha256';
export const SHARE_HEADER_PDF_PAGES = 'X-Pdf-Pages';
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
  /** Placements in one PUT …/placements request. */
  placementsPerRequest: 100,
  participantsPerShare: 200,
  /** PDFs an account keeps with the service: every version that is kept, counting ended shares until they are purged. */
  storedBytesPerAccount: 1024 ** 3,
  expiresInDays: { min: 1, max: 90, default: 30 },
  emailChars: 320,
  /** A sign-in lasts this long, as long as the longest link. */
  sessionDays: 90,
  pageSize: 500,
  retentionDays: 30,
} as const;
