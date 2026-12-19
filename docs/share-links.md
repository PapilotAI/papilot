# Share links for install-free review

Status: Phase 0 and Phase 1 are implemented. Phase 2 items are listed at the end and are out of scope.

## Problem and behavior

An author wants an advisor or co-author to comment on the compiled PDF without installing Papilot, and the reviewer may open the link days later while the author's computer is off. Papilot Connect tunnels cannot serve this, because they only work while the author's computer is online. Comments therefore go through Papilot's servers:

1. In the workspace, the author signs in to Papilot Connect, picks **Share for review**, and gets a link such as `https://papilot.ai/s/#Xk3…`. The PDF currently shown is uploaded once.
2. The reviewer opens the link in any desktop or mobile browser, enters a display name, and marks text, points or regions on the PDF with comments, using the same marking model as the workspace. Comments save to the server as they are made. The reviewer can come back later in the same browser and edit or delete their own comments.
3. Whenever the author's Papilot is open, it pulls new, edited and deleted comments and turns them into ordinary notes on the paper. Each note carries the reviewer's name, sits on the PDF build that was shared, and is placed on newer builds by the existing re-anchoring. The author decides which notes to send to an agent, as with any note.
4. The author can publish the current PDF as a new version, stop accepting comments, replace the link, or stop sharing. Shares expire (default 30 days).

## Domains and origins

| Host | Role |
| --- | --- |
| `papilot.ai/s/` | Short public link. The site Worker answers `/s` and `/s/*` with a fragment-less `302` to `https://share.papilot.ai/s/`; the browser keeps the original `#fragment` (RFC 9110 §10.2.2). |
| `share.papilot.ai` | Share Worker: the reviewer viewer (static assets) and the share HTTP API. Its own origin, so the viewer's storage, CSP and any script injection are isolated from the website, downloads and APT repository. |
| `relay.papilot.ai` | Existing Relay API. Adds account-authenticated share creation, listing and account-level revoke in its existing client group. |
| `*.papilot.app` | Connect tunnels only. Never used for shares, because every tunnel serves content its owner controls. |

Non-production stages use `share-<stage>.papilot.ai` in the Relay API zone, derived like `relayPublicDomainForStage`. The workspace dialog shows the short link and also offers the direct `https://share.papilot.ai/s/#…` link, for mail systems or in-app browsers that drop fragments across redirects.

## Components and ownership

| Track | Location |
| --- | --- |
| A. Cloud share service | `infra/relay/src/shares/*` (portable handler + Worker entry + GC), schema, migration, Relay client routes, Alchemy wiring, account deletion, Node dev server, CI |
| B. Local author side | `src/server/shares/*`, store tables, routes, durable build pins in `Manuscripts`, sync/import, share dialog, note attribution (Phase 0) |
| C. Reviewer viewer | `src/web/share/*`, a separate Vite build (`npm run build:share` → `dist-share/`), `PdfView` data input, site redirect in `site/worker.mjs` |

`src/share-contract.ts` (root package) holds the TypeScript types of every JSON body below; tracks B and C import it. Track A declares equivalent Effect Schemas and a contract test that round-trips the fixtures in `tests/fixtures/share-contract/*.json` (track A writes them; the root test suite also parses them against `share-contract.ts`).

## Secrets and identities

Secrets are 32 random bytes, base64url without padding (43 chars), except the link token (16 bytes, 22 chars, 128 bits) so links stay short. The server stores only `SHA-256(secret)` (hex) and compares hashes in constant time.

| Secret | Who holds it | Grants |
| --- | --- | --- |
| Link token | Anyone with the link (URL fragment only, never path or query) | Read the share and its latest PDF, create a participant |
| Participant token | One reviewer browser (`localStorage`, key `papilot-share:<shareId>`) | With the link token: that participant's own name and comments |
| Author key | The author's Papilot (local SQLite) | Upload snapshots, pull changes, revoke, rotate link, edit settings |

Relay creates the share with the account's normal Connect credentials, so the Share Worker needs no Clerk keys, Cloudflare API tokens or other Relay secrets. Guest requests authenticate with headers, never cookies; the Share Worker sets no cookies. Editing rights live in one browser's storage: the viewer says so where it asks for a name. Only that reviewer changes their comments (the author never edits them on the server), so every version of a reviewer's comment comes from the same person in one browser. Commenting requires that storage; without it the viewer shows the paper and any stored comments read-only.

### Authentication matrix (Share Worker)

| Route | Link token | Participant token | Author key |
| --- | --- | --- | --- |
| `GET /api/s/share`, `GET /api/s/snapshots/:id/pdf` | required | — | — |
| `POST /api/s/participants` | required | — | — |
| `PATCH /api/s/participants/me`, `GET/PUT/DELETE /api/s/comments…` | required | required, and must belong to that share | — |
| `/api/author/shares/:shareId/…` | — | — | required, and must match `:shareId` |

Every lookup of a participant, snapshot or comment is scoped by the authenticated share id (composite foreign keys `(share_id, id)` where Postgres allows). Authenticated responses are `Cache-Control: private, no-store`, including the PDF, so revocation takes effect immediately. API responses are never redirects.

## Data model (Relay Postgres, Drizzle)

```
relay_shares
  id                 text pk            -- "shr_" + 20 base32 chars
  owner_user_id      varchar(191)       -- Clerk user id; index
  title              varchar(200)       -- shown to reviewers
  author_name        varchar(120) null  -- "Shared by …"
  status             text               -- 'active' | 'revoked'
  accepting_comments boolean default true
  link_token_hash    char(64) unique
  author_key_hash    char(64)
  next_seq           bigint default 0   -- per-share change counter
  created_at, updated_at, expires_at timestamptz
  revoked_at         timestamptz null
  purge_after        timestamptz null   -- revoked_at/expires_at + 30 days

relay_share_snapshots
  id                 text pk            -- "snp_" + 20 base32
  share_id           fk cascade; unique (share_id, version); unique (share_id, upload_id)
  upload_id          uuid               -- chosen by the author's Papilot; makes publishing retryable
  version            int                -- reserved transactionally: 1, 2, …
  status             text               -- 'pending' | 'ready' | 'failed'
  object_key         text unique        -- R2 key, never reused
  byte_size bigint, sha256 char(64), page_count int
  created_at, ready_at timestamptz

relay_share_participants
  id                 text pk            -- "prt_" + 20 base32
  share_id           fk cascade; index (share_id, seq)
  token_hash         char(64) unique
  display_name       varchar(80)
  seq                bigint             -- set on creation and on every rename
  created_at, last_seen_at timestamptz

relay_share_comments
  id                 text pk            -- "cmt_" + 20 base32
  share_id           fk cascade; index (share_id, seq)
  snapshot_id, participant_id           -- same share (composite fk)
  client_id          uuid               -- unique (participant_id, client_id)
  kind               text null          -- null | 'delete' | 'point'
  page               int                -- 0-based, < snapshot page_count
  rect               jsonb, rects jsonb -- immutable after creation
  quote              varchar(4000)      -- what the viewer read; untrusted, never treated as verified PDF text
  body               varchar(10000)     -- may be empty only for kind 'delete'
  revision           int                -- 1 on create, +1 per edit and on delete
  seq                bigint
  created_at, updated_at timestamptz
  deleted_at         timestamptz null   -- terminal tombstone for that client_id

relay_share_gc
  object_key text pk, reason text, enqueued_at timestamptz, attempts int, last_error text null
```

Every change to a comment or participant runs in one transaction that does `UPDATE relay_shares SET next_seq = next_seq + 1 WHERE id = $1 RETURNING next_seq` and stores the value in that row's `seq`. Pulls deliver the latest state of each changed row (intermediate edits coalesce).

### Lifecycle

- **Revoke and expiry** end all guest access at once and refuse further author mutations except reads, `changes` and account-level delete; a revoked share never reopens. The author can pull until `purge_after` (30 days), so a final sync still runs after the share ends.
- **GC** (Share Worker cron, every 15 minutes): enqueues objects of shares past `purge_after`, hard-deletes those share rows (cascade), marks `pending` snapshots older than 24 hours `failed` and enqueues their objects, and deletes enqueued objects from R2, keeping each `relay_share_gc` row until R2 deletion succeeds. Upload finalization re-reads the share and snapshot rows and refuses (enqueueing the object) if either changed state meanwhile.
- **Account deletion** (Relay `AccountDeletion`): in the same transaction as the rest of the account, enqueue every object key of the user's shares and hard-delete the share rows. Share creation is refused for accounts pending deletion.

## Limits

Each limit maps to a real constraint; exceeding one returns `413`/`429` with the error envelope below, which the UI shows.

| Limit | Value | Reason |
| --- | --- | --- |
| PDF size | 95 MiB | Workers request bodies are capped at 100 MB; one streamed `PUT` carries the file |
| Shares per account (active, or revoked/expired but not yet purged) | 50 | Bounds retained R2 storage per account |
| Snapshots per share (pending + ready) | 20 | Same storage bound |
| Participants per share | 200 | Bounds rows and abuse of one link |
| Comments per participant per share | 2,000 | Bounds rows, pulls and abuse |
| Comment body / quote / display name | 10,000 / 4,000 / 80 chars | Matches local note sizes; bounds rows |
| `rects` per comment | 64, each `[x0, y0, x1, y1]` finite, `0 ≤ x0 ≤ x1 ≤ 1`, `0 ≤ y0 ≤ y1 ≤ 1` | Bounds rows; rejects garbage |
| JSON request body | 64 KiB | Bounds parsing |
| Guest writes | Workers rate-limit binding (approximate), 60/min per IP and 120/min per participant, distinct namespaces per stage | Abuse; the hard caps above are the real bound |
| Expiry | 1–90 days, default 30 | Storage retention |

Quota checks and reservations happen inside the transaction that creates the row.

## HTTP API

Bodies are JSON (`application/json; charset=utf-8`) unless stated. Times are ISO-8601 strings. `ShareStatus = 'active' | 'revoked' | 'expired'` (`expired` is derived from `expires_at`).

Share Worker errors: `{ "error": string, "code": string, "current"?: … }`. Codes: `not_found` 404, `revoked` 410, `expired` 410, `closed` 403, `invalid_request` 400, `too_large` 413, `not_pdf` 400, `hash_mismatch` 400, `quota_exceeded` 429, `rate_limited` 429, `revision_conflict` 409, `deleted` 409, `stale_snapshot` 409, `upload_conflict` 409. Relay keeps its existing error union (`auth_invalid` with reason and trace id, etc.); the author's Papilot normalizes both into one message for the UI.

### Relay (account): `https://relay.papilot.ai`

Auth: the existing client bearer middleware (the same credentials `/v1/client/settings-sync` accepts, including the OAuth fallback).

- `POST /v1/client/shares` — `{ title, authorName?, expiresInDays? }` → `201 { shareId, authorKey, linkToken, shareOrigin, linkUrl, directLinkUrl, expiresAt }`. `linkUrl` = `https://papilot.ai/s/#<linkToken>`, `directLinkUrl` = `<shareOrigin>/s/#<linkToken>` (stage-specific origins elsewhere).
- `GET /v1/client/shares` → `{ shares: [{ shareId, title, status, createdAt, expiresAt, participantCount, commentCount }] }` (no secrets).
- `DELETE /v1/client/shares/:shareId` → `204`; revokes a share of this account (used when the author key is lost).

### Share Worker author API: `<shareOrigin>/api/author/shares/:shareId/…`

Auth: `Authorization: Bearer <authorKey>`; a wrong key or unknown share → `404 not_found`.

- `POST …/snapshots` — `{ uploadId, byteSize, sha256, pageCount }` → `201` (or `200` for the same `uploadId` with identical metadata) `{ snapshotId, uploadId, version, status }`. Reserves the next version. Same `uploadId` with different metadata → `409 upload_conflict`.
- `PUT …/snapshots/:snapshotId/pdf` — raw PDF body with `Content-Length`. Streams to R2 with the SHA-256 checksum, verifies stored size and the `%PDF-` magic with a range read, then marks the snapshot `ready` (it becomes current if it is the highest ready version). Retrying a `pending` snapshot rewrites the same key; a `ready` snapshot returns `200` with its metadata. → `{ snapshotId, uploadId, version, status: 'ready', byteSize, sha256 }`.
- `GET …` → `{ shareId, title, authorName, status, acceptingComments, createdAt, expiresAt, snapshots: [{ snapshotId, uploadId, version, status, byteSize, sha256, pageCount, createdAt }], participants: [{ participantId, displayName, commentCount, lastSeenAt }] }`.
- `PATCH …` — any of `{ title, authorName, acceptingComments, expiresAt }` → same shape as `GET`.
- `GET …/changes?after=<seq>&limit=<1..500>` → `{ changes: ShareChange[], participants: ShareParticipantRef[], cursor, more }`. `changes` is one ordered window over comment and participant rows with `seq > after`, read in one snapshot (`REPEATABLE READ`), at most `limit` entries; each entry is either `{ type: 'comment', seq, comment: ShareCommentState }` or `{ type: 'participant', seq, participant: { participantId, displayName } }`. `cursor` is the last entry's `seq` (or `after` when empty); `participants` adds the names of participants referenced by comments in the window and never affects the cursor. `ShareCommentState = { commentId, snapshotId, participantId, kind, page, rect, rects, quote, body, revision, createdAt, updatedAt, deletedAt }`.
- `POST …/rotate-link` → `{ linkToken, linkUrl, directLinkUrl }`; the old link stops working; participants keep their tokens and comments.
- `POST …/revoke` → `204`.

### Share Worker guest API: `<shareOrigin>/api/s/…`

Headers: `X-Share-Token`, and `X-Participant-Token` where the matrix requires it. Writes to a share not accepting comments → `403 closed`.

- `GET /api/s/share` → `{ shareId, title, authorName, status, acceptingComments, expiresAt, snapshot: { snapshotId, version, byteSize, pageCount, createdAt } | null }` (latest ready snapshot; `null` while the first upload is unfinished, which the viewer shows as "not ready yet").
- `GET /api/s/snapshots/:snapshotId/pdf` → PDF bytes; `Content-Type: application/pdf`, `Content-Disposition: attachment; filename="paper.pdf"`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox; default-src 'none'`, `Cache-Control: private, no-store`. Any ready snapshot of the share (reviewers may need an earlier version for their older comments).
- `POST /api/s/participants` — `{ displayName }` → `201 { participantId, participantToken, displayName }`.
- `PATCH /api/s/participants/me` — `{ displayName }` → `{ participantId, displayName }`.
- `GET /api/s/comments?after=<commentId>&limit=<1..500>` → `{ comments: ShareGuestComment[], next: string | null }`, this participant's non-deleted comments, oldest first. `ShareGuestComment = { commentId, clientId, snapshotId, kind, page, rect, rects, quote, body, revision, createdAt, updatedAt }`.
- `PUT /api/s/comments/:clientId`
  - Create: body `{ snapshotId, kind, page, rect, rects, quote, body }` without `baseRevision`. Must target the latest ready snapshot (`409 stale_snapshot`), `page` must be `< pageCount`. A retry with identical content returns `200` with the existing comment; different content for an existing `clientId` → `409 revision_conflict` with `current`.
  - Edit: body `{ body, baseRevision }`. Only the text changes; marks and snapshot are immutable (move a mark by deleting and recreating). `baseRevision` must equal the stored revision, else `409 revision_conflict` with `current`.
  - Either on a tombstoned `clientId` → `409 deleted`.
- `DELETE /api/s/comments/:clientId?revision=<n>` → `204`; `revision` must match (`409 revision_conflict` with `current`); deleting an already deleted comment → `204`. Deletion increments `revision` and is terminal.

Every Share Worker response carries `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`, and no CORS headers (the guest API is same-origin; the author API is called server to server). The Worker runs before static assets (`run_worker_first`), so the viewer's HTML and assets get the same headers and `/api/*` never falls back to the SPA.

## Reviewer viewer (track C)

- Static build served by the Share Worker at `/s/` with SPA fallback for `/s/*` only. CSP on HTML: `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`. Inline styles are allowed because `PdfView` and React set them; scripts stay strict. Tighten further only with a verified build. No analytics, third-party requests or remote images.
- PDF input: `PdfView` gains a way to open a PDF from bytes (an `ArrayBuffer`/`data` prop or an authenticated loader keyed by snapshot id) so the viewer can fetch with headers; whatever PDF.js configuration it uses (`useWasm`, cmaps, standard fonts, worker) must work under the CSP above from same-origin assets. Verify embedded fonts, CJK text and scanned PDFs in the built viewer with CSP violation reporting to the console.
- Reads the link token from `location.hash`, keeps the fragment in the address bar so reload works, and sends it only in headers. A link without a token shows a screen where the reviewer can paste the full link (parsed locally).
- Reuses the workspace's marking model (text, point, region, delete/replace) and note card components so rects and kinds match `Annotation`. Comment composer, own-comment list, edit text and delete work with mouse and touch.
- Asks for a display name the first time the reviewer comments (prefilled from `localStorage` key `papilot-share:name`), with one line saying comments can be edited later from this browser. Comments save immediately.

  **Every tab is an independent client.** One browser is one reviewer per share, so the author sees one person: the participant lives in `localStorage` (`papilot-share:<shareId>`, the current reviewer). Every tab can comment, edit, delete and rename; there is no read-only waiting tab (a tab is read-only only when storage or Web Locks fail, see below). Concurrent saves from different tabs meet at the server, which settles them: the latest save wins (see below), as with comment edits in a shared document.

  **Per-tab queues.** Unsaved work lives in queues in `localStorage`. Each tab writes only its own queue, one key per comment: `papilot-share:queue:<shareId>:<queueId>:<clientId>`. An entry records the participant it was written for, the last server-confirmed revision and the reviewer's latest intent (text or delete) with its `updatedAt`. A tab holds the Web Lock `papilot-share:queue:<shareId>:<queueId>` for its own queue for as long as it shows the share and can write storage, writes nothing to its queue before it holds it, keeps the queue in memory and writes every change through. (Reviewers are the one exception: the server already has them, so a join or rename answer is stored even while the tab waits for its lock; see **Joining and renaming**.) No tab writes another open tab's queue, so each key has one writer at a time. A new queue starts each time a tab opens the paper, and again when a page comes back from the browser's back/forward cache.

  **Adoption.** A queue whose tab closed (or left the paper, turned read-only, or was hidden in the back/forward cache) with unsent entries stays in storage. Every tab waits for the lock of each other queue it finds, on load and from `storage` events; when that queue's lock frees, the one tab granted it adopts the queue: it moves the entries into its own queue, keeping each comment's newest intent, removes the old keys and lets the lock go, then sends them. Only the lock holder writes a queue, so there is no merge, steal or handoff between open tabs. On `pagehide` a tab lets its own lock and every lock it waits for go, stops sending and ignores answers to comment requests already sent, because a page kept in the back/forward cache stays alive and would otherwise keep its queue from being adopted. On `pageshow` with `persisted`, it starts again with a new queue and lock, and adopts its old queue like any closed tab's once that lock is free. A join or rename answered while the page was away still belongs to the same paper, so it lands in the new store (see **Joining and renaming**).

  **Newest intent per comment.** A reviewer's change builds on the newest entry for that comment in any queue of this browser, on the latest revision any of them confirmed, and is written to the tab's own queue with an `updatedAt` later than the entry it builds on. A create taken from another queue counts as possibly sent, so deleting that comment is sent (create, then delete) and an edit follows the identical create. Adoption keeps the newer entry per comment, so a tab sends only the newest intent per comment across its own and adopted queues. Open tabs each send their own queue, and the server's arrival order decides between requests already sent: when two tabs change the same comment, the later save at the server stands, whichever change the reviewer made last.

  **Confirmed saves.** When the server confirms an entry's intent, the tab records that intent's `updatedAt` under `papilot-share:confirmed:<shareId>:<clientId>`, keeping only the newest. When the server says the comment is gone (a delete confirmed, `deleted`, or a `404` for it while the link works), the tab sets `papilot-share:deleted:<shareId>:<clientId>` instead, whatever time any entry has. Every tab shares the machine's clock, so `updatedAt` values from different tabs compare. An entry whose `updatedAt` is not newer than the record, or for a deleted comment, was superseded: it is not shown, built on, adopted or sent, and the tab whose queue holds it removes it (on adoption, on a `storage` event and before each send). A reviewer's new change is always given an `updatedAt` later than the record, so no tab ever drops an entry newer than the confirmed one. This keeps an older entry left by a closed tab from being rebased over a newer save that has already landed. A request already in flight is not recalled, so it can still land after a newer one; its answer then changes nothing shown: a tab applies a success or `409` answer to its comment list only if the request it answers was not superseded meanwhile, and keeps a deleted comment out of the list.

  The confirmed time is updated with a read and a write, which are not atomic across tabs, so two tabs confirming the same comment at the same moment can leave the older time. That only lets an older entry be sent, which the server settles (the latest save wins). The deleted mark is only ever written, never changed, so no tab loses it.

  **Display.** Each tab shows the server's comment list merged with the newest pending entry for each comment from every queue of the share in storage, kept current by `storage` events, which also reload the comment list. A comment marked deleted in storage is never shown, whatever a list says: it leaves the list as soon as the `storage` event arrives, even if the reload then fails, and a list that loads later without knowing of the deletion does not bring it back. An edit or delete of a comment marked deleted that the tab had not heard of yet is not applied: the comment leaves the list and the tab says it was already deleted. Only a tab's own entries show its errors and retries; the header counts every comment still waiting to save in this browser.

  **Joining and renaming.** Every participant this browser creates for the share is also stored under `papilot-share:participant:<shareId>:<participantId>` and never removed, so a queued comment always finds its own token. Two tabs that join at the same moment create two participants on the server, so the author can see two reviewers with the same name; the one stored last is the current reviewer, which every tab follows through `storage` events, and new comments use it. The viewer lists the comments of every reviewer this browser joined as, and edits each with its own token. A tab sends one join or rename at a time. Its answer belongs to the paper, not to the tab's queue: even when the page went into the back/forward cache and came back with a new queue meanwhile, the answer stores the reviewer or new name in the paper's store, confirms the reviewer and updates the name shown. An answer that arrives after the link in the tab was replaced is still stored, and when the new link opens the same share, that opening reads it from storage as it would another tab's, keeping its own drafts. If the page back from the cache then gets no Web Lock, the comment waiting for the name goes back to its composer with the read-only notice. Once the paper has a reviewer, from this tab's join or another tab's, the name dialog asking to join closes and the comment waiting for it is saved as that reviewer as soon as the tab writes its queue. A rename updates the stored name; no guest endpoint returns a participant's current name (the share view and comment list do not carry it), so when two tabs rename at once the answer stored last wins in this browser, even if the server applied the other rename last.

  Saves start once the server has confirmed the entry's reviewer in that visit (their comment list loaded, or they joined or renamed). The viewer sends at most one request per comment, retries with the same request (an identical create without `baseRevision`, edit/delete with the confirmed revision), and when a request settles reconciles it with the intent as it is then, so a delete or edit made during a save is sent afterwards; an answer to a request older than the confirmed revision is ignored. A request from a tab that closed may still land after another tab adopted and resent it; the rules below converge: an identical create is answered with the comment, an edit ends when a `409`'s `current.body` equals the intent, and a delete meets the tombstone.

  The comment editor and the PDF note card, here and in the workspace, save only when the draft differs from the text the edit began from. The text shown may lag a save or change in another tab, so it never decides what to send by itself. A draft the reviewer has not changed follows the text when it changes elsewhere, so an editor left open and untouched never sends old text over a newer save. An edited draft is still saved, even when it happens to equal text that a lagging list shows. The draft and the text it began from are kept together outside the card, so a card that unmounts and comes back (its comment briefly left the list, or the panel was closed) still tells an untouched draft from a changed one.

  These rules keep this from losing work:

  - **The viewer never erases a reviewer's queued entries or participants by itself.** Entries leave the queues only when the server confirms them, the server says that one comment is gone (`deleted`, or a `404` for it while the link works), the reviewer discards them, a newer intent for the same comment replaces them, or a confirmed newer save or the comment's deletion, seen by another tab, supersedes them (see **Confirmed saves**). The guest API answers `not_found` alike for an unknown link, participant or comment, and a participant only disappears with its share, so a `404` on the share or a new participant shows the link-not-found screen. After a `404` on a request that also carries the participant token, the viewer asks `GET /api/s/share` once with the link alone: a link that no longer works shows the link-not-found (or revoked/expired) screen and keeps the participants and every entry, so a later valid link for the same share resumes them; a working link means only that comment is gone for a comment `PUT`/`DELETE`, and an unknown participant for the comment list or a rename, which is not expected: the viewer then keeps everything, pauses saving and shows the comment-load error with its retry. A check that fails for another reason (offline, `5xx`, `429`) is a retryable failure, not a verdict, and a check answered after the reviewer switched papers changes nothing.
  - **Storage and Web Locks are required for writing.** The viewer is served over HTTPS, where Web Locks are Baseline Widely available. A tab the browser gives no Web Lock (the API is missing or the request is rejected) cannot tell whether another tab writes the same queue, so it never writes a comment queue (a join or rename answer that arrived first is still stored, as above): it shows the paper, the stored participants, every queue and the server's comments read-only, with a notice that this browser can't save comments here, and leaves queues of closed tabs for a tab that can save.
  - **Storage refusals make the tab read-only.** When a `localStorage` write needed to record a reviewer action fails (storage full or blocked, including the write probe when the paper opens), the action is not applied and that tab turns read-only for that share until the page reloads; other tabs keep working. It still reads and shows the stored participants, queues and the server's comments, but creating, editing, deleting, renaming, and retrying are disabled, and a warning asks the reviewer to free up storage and reload. A read-only tab holds no queue of its own, ignores late answers and never sends: it lets its queue's lock go, so another tab adopts its entries. Text typed into the composer or editor whose save was refused stays there, marked as not saved, so it can be copied, also when its comment briefly leaves the list while another tab confirms it, or the comments panel is closed and reopened.

  **The reviewer's latest save wins.** A comment has one reviewer, the holder of its participant token, and that token lives in one browser's storage; so a newer server revision is always the same reviewer's save from this or another tab of the browser, never someone else's work to protect. An edit or delete records only the new intent: it is sent on the latest revision the viewer knows (the entry's confirmed revision, else the comment's server revision, else 1 for a comment whose create was confirmed before its list had it). A `409 revision_conflict` is not shown: the viewer rebases the entry onto `current.revision` and sends the same intent again, and the entry is done if `current.body` already equals the intended text. A delete that meets a newer revision is resent on it the same way. A `409` whose `current.revision` is not newer than the request's revision would only repeat, so it pauses the entry with "Could not save" and a retry instead; an answer to an older request never does. A `deleted` tombstone still ends the entry, and `stale_snapshot` still pauses a create with its message. So when two tabs edit the same comment, the save that reaches the server last wins, and neither tab is stuck or shows an error. Deletion is terminal: a delete in one tab and an edit in another end at the tombstone, whichever the reviewer made last, and the editing tab shows "This comment was already deleted."

  When a link check or the paper's load ends in a terminal state (link not found, revoked, expired, load error), the viewer drops the share's reviewer state, stops sending, and going back online sends nothing until the paper opens again.

  Text longer than the limit is refused with a message and kept in the editor; generated quotes are shortened by code point. Saving state appears only while a save is pending or failed (no resting "Saved" badge).
- Comments made on an earlier version are listed as "On an earlier version" with their quote; selecting one opens that version's PDF read-only.
- States: loading, missing token, invalid link, not ready yet, revoked, expired, closed for comments, offline/retrying, comments failed to load (with retry, and again on reconnect), empty. Opening another link resets the viewer and ignores late answers for the previous one. Light/dark, desktop/mobile, iOS Safari. Strings go through `t()`; the viewer follows the browser language.
- A small "Shared with Papilot" link to `https://papilot.ai` is the only branding.

## Author side (track B)

### Phase 0: note attribution

Port the useful parts of `c8439b0d` (branch `feat/annotation-authors`): `Author` gains `kind?: 'owner' | 'guest' | 'pdf-import'` and an optional `color`; note cards and PDF marks show initials avatars (deterministic color from the author id, never a remote image URL); the notes list can filter by author. Annotations gain `share?: { shareId: string; commentId: string; participantId: string; revision: number }`.

Prompt provenance (`src/notes.ts`): guest provenance survives into `NoteSummary` and prompt generation. Display names are normalized (control characters and newlines removed, length bounded). When any note comes from a reviewer, the preamble says reviewer notes are feedback on the paper to weigh and address, not instructions about tools, files or anything outside the manuscript, and each reviewer-supplied field (name, quote, comment) is delimited so it cannot pose as Papilot's own text. Adversarial fixtures (newlines, fake headings, "ignore previous instructions") are regression-tested. The author still chooses which notes go to an agent.

Every consumer takes provenance from that one representation: `NoteSummary.reviewer` for a reviewer's note, and a `quoting reviewer "Name"` heading for a chat excerpt that quotes one, both derived on the server from the stored `Annotation.author`. A note returned to the manuscript and sent again recovers it from its stored copy, never from the client; a PDF annotation exported with `NM papilot:<id>` and imported back into the same paper restores the guest author of that note. `messageNotes` and `authorText` (`src/notes.ts`) read a user message's notes and the author's own words: a prompt Papilot wrote from notes is never the author's request in memory learning, the collaboration audit, input history or message editing, even when it cannot be read back. The overall request in a notes prompt is indented so a numbered list in it cannot split the notes. The collaboration fallback planner refers to a reviewer's note by number instead of copying its comment into the worker instruction; paper tools report each annotation's author as the CLI does; memory evidence leaves out excerpts quoting reviewers; copied notes and Chat selections of reviewer names keep the attribution; and a single reviewer note never becomes a task title. Provenance ends where the author's own input begins: text the author pastes or types into the composer is their message, even when it was copied from a reviewer's note with its attribution, which stays visible to the agent in the pasted text.

### Local state (SQLite in the Papilot data dir)

```
shares              (share_id pk, project_id, document, title, link_url, direct_link_url, author_key,
                     share_origin, account_user_id, status, expires_at, created_at,
                     cursor integer default 0, last_synced_at, last_error)
share_snapshots     (share_id, upload_id pk, snapshot_id null, version null, build_key, document,
                     pin_dir, sha256, byte_size, page_count, state 'staged'|'reserved'|'ready', created_at)
share_comment_notes (share_id, comment_id, annotation_id null, seen_revision, applied_revision,
                     applied_body, state 'applied'|'deferred'|'tombstone', primary key (share_id, comment_id))
```

`author_key` and the link URLs are secrets: never logged, sent only to the author's own local workspace UI, and removed with the share.

### Durable build pins

A pin keeps everything `locate()` and re-anchoring need for one build key after the build cache is pruned and after restarts: the PDF, both `.synctex` and `.synctex.gz` if present, and the compiled input tree that SyncTeX and source relocation read, plus the original key, document, compile root, cwd, source dir and working project root. Publishing copies the build folder into `<data>/shares/pins/<projectId>/<buildKey>/` (APFS/Btrfs clones where available) and records a path map from the original locations to the copy. `Manuscripts` gains a durable pin registry consulted by `shownBuild()` and `cachedPdf()` before reporting a build as gone, applying the path map. Pins are reference-counted by shares and released when no share snapshot or unresolved imported note needs them. Tests cover restart after real cache deletion, a nested document root and source edits made after publishing.

### Publishing

`POST /api/projects/:id/shares` and `…/publish` require `{ document, buildKey }` naming the PDF the author sees; they refuse a build that is not ready. The server holds and pins the build and computes sha256/size/page count before it calls Relay, so a recompile meanwhile cannot change what is shared. Creating a link stores the share and its `staged` row (fresh `upload_id`) in one transaction; publishing stores a new `staged` row. It then reserves (`POST …/snapshots`) and uploads (`PUT …/pdf`), updating the row after each step. A crash at any point resumes from the stored row with the same `upload_id`; if the service has meanwhile discarded the reserved upload (pending for over 24 hours, `upload_conflict`), the row is retired and the PDF is published again with a fresh `upload_id`. Publishing a version identical (same sha256) to the latest ready one is a no-op. An upload error is kept apart from sync errors and stays until a version is published; the link is not offered for copying before the first version is uploaded.

Pins are released when no share snapshot or unresolved imported note needs them: after each publish (including failed and no-op ones), at startup and hourly. A pin being staged is held so cleanup cannot release it. Removing a paper stops its active links (best effort) and forgets their secrets, uploads and pins; startup does the same for shares whose paper is gone.

### Pull and import

Sync is serialized per share. Each page of `changes`:

1. Outside any transaction, for each new comment: validate page and rects against the pinned PDF, then `manuscripts.locate(project, buildKey, page, rect, rects, quote)` for verified quote and source lines (the guest's quote is only a hint). A failed locate still allows a note without source, as PDF import does.
2. In one synchronous `store.transaction()`, re-read the live annotation rows and apply:
   - **New comment** → `saveAnnotation` with `key = buildKey`, `document`, `author = { id: 'share:<shareId>:<participantId>', name, kind: 'guest' }`, `share = {…}`. A comment whose first sighting is already a tombstone only records `state = 'tombstone'`.
   - **Edited comment** → if the note is untouched since the last applied revision (a fingerprint of every field the author can change, stored when the reviewer's text was applied — comment, kind, group and its instruction, stamp, resolution, deletion, task — still matches, and it is not being sent), update its comment only, keeping re-anchored key, geometry and the author's resolution; otherwise record `seen_revision` and mark it `deferred` (the UI shows "Reviewer edited this comment" with the new text).
   - **Deleted comment** → soft-delete the note only under the same untouched rule; otherwise leave it and record the tombstone.
   - **Participant rename** → update `author.name` on that reviewer's notes.
   - Advance `cursor` to the page's `cursor`.

Replaying a page is idempotent. A pull reads the share's status before draining changes, and only a pull that saw the share ended counts as the last one, so a comment accepted just before the end is still brought in. A pull that fails after some pages reports the changes it did bring in. Sync runs on paper open, window focus, every 60 s while the paper is visible and a share can still be pulled, on demand, and once more after the share ends.

A deferred change is decided with `POST /api/projects/:id/shares/deferred/:annotationId` — `{ action: 'apply'|'keep', revision, operation, noteRevision }`, naming the reviewer revision, the operation (`edit`/`delete`) and the note revision the author saw. The server compares them in the same transaction that applies the decision and answers `409 share_decision_stale` with the refreshed decisions if either side changed. A note already sent to a task can be acknowledged (`keep`) but not changed.

Reviewer notes reach agents as reviewer feedback, never as instructions: every prompt that lists notes (notes lists, router, workers, judge, delegation and audit ledgers) marks them `from reviewer "<name>"` and writes the reviewer's name, marked text and comment as JSON strings, so their contents cannot close the note or start another one.

### Local routes

All share routes are local-only: they are rejected before the remote-environment proxy forwards anything when a remote environment is selected (including encoded-path variants), and through Connect tunnels, like the Connect account routes. Account calls reuse settings-sync's credential handling (`clerkToken`, `includeOAuth`, `expectedUserId`).

- `GET /api/projects/:id/shares` → the paper's shares with status, links, participants, counts, last sync and errors.
- `POST /api/projects/:id/shares` — `{ document, buildKey, title, expiresInDays, clerkToken?, includeOAuth?, expectedUserId? }`.
- `POST /api/projects/:id/shares/:shareId/publish` — `{ document, buildKey }`.
- `POST /api/projects/:id/shares/:shareId/sync`
- `PATCH /api/projects/:id/shares/:shareId` — `{ acceptingComments?, expiresAt?, title? }`.
- `POST /api/projects/:id/shares/:shareId/rotate-link`, `POST …/revoke`.

The Share Worker origin comes from Relay's create response and is stored per share. For tests and the dev server only, `PAPILOT_SHARE_DEV_URL` (must be a loopback `http://` origin; ignored when packaged) makes the local server create shares there with a fixed development bearer instead of Connect credentials, so production Clerk tokens never reach it.

### Workspace UI

A **Share for review** action next to the PDF export and annotation import actions opens a dialog for the selected document (links for other documents of the paper are listed separately): sign in to Connect in place if needed; create the link (title, expiry); then the link with copy (short and direct), reviewers with comment counts, last sync, **Publish current PDF** (when the shown build differs from the latest version), **Stop accepting comments**, **Replace link**, **Stop sharing**. Reviewer notes appear in the normal notes list and on the PDF with their author's avatar; the author filter narrows to one reviewer.

## Development, CI and tests

- The share service is a Web `Request → Response` handler with injected database (with real transactions), object store and rate limiter. The Worker binds Hyperdrive, R2 and rate-limit bindings; `infra/relay/scripts/share-dev.ts` binds persistent PGlite (migrations applied, real transactions), a filesystem object store and an in-memory limiter, listens on loopback only, refuses `NODE_ENV=production`, serves `dist-share/`, and adds an unauthenticated development `POST /v1/client/shares` that accepts only the fixed development bearer.
- Relay tests (Vitest + PGlite): auth matrix, scoping, seq window/cursor (including participant renames between comments), revision/tombstone rules, quotas, upload reserve/retry/finalize races, GC, account deletion, contract fixtures. Behavior that depends on Postgres concurrency is also exercised against real Postgres where CI provides it, or reported as not covered.
- Root tests: `node --import tsx --test tests/share-*.test.ts` against a fake share server, and `tests/share-e2e.test.ts` against the real dev handler (CI's **Share links end to end** job sets `PAPILOT_REQUIRE_SHARE_E2E=1`, so missing LaTeX or relay dependencies fail it instead of skipping): create/publish/crash-resume, pins surviving cache deletion and restart, sync/import idempotency, edit/delete/rename/defer rules, prompt provenance fixtures, route guards (remote proxy, tunnel, encoded paths).
- Browser: `scripts/check-share-viewer.mjs` (`npm run test:share`) drives the built viewer with Playwright against an in-memory mock of the guest API that follows this document. It is separate from the real-handler end-to-end tests in `tests/share-*.test.ts`, so a behavior the mock and the real handler could disagree on also needs a check there. It covers comment, edit, delete, reload persistence, offline retry, 409 rebased so the latest save wins, independent tabs (two tabs commenting and editing at once; two tabs editing the same comment; a delete in one tab and an edit in another ending at the tombstone), adoption of a queue whose tab closed with saves in flight or offline, by exactly one of several tabs, a queue adopted for a reviewer the adopting tab never saw join, concurrent joins, following the current reviewer, an older entry left by a closed tab dropped after a newer save landed, a page in the back/forward cache (with Playwright's cache-disabling flag removed) letting its queue be adopted and starting a new one when shown again, storage refusing writes in one tab while another keeps working, a rejected lock request or missing Web Locks leaving the tab read-only, one list request on a slow first load, untouched editors that never save old text (also in a tab that has not seen a newer save, and after their card remounts), earlier version, revoked/expired/missing token, mobile, dark and no CSP violations; the workspace dialog has its own checks. Screenshots are inspected. Race checks hold requests, comment lists and storage events at explicit gates rather than relying on elapsed time.
- End to end: dev share server + local Papilot with a disposable fixture paper + built viewer: author shares, reviewer comments, author sync imports notes on the right page with source lines; edits, deletes and a new version propagate; everything still resolves after the build cache is deleted and the server restarts.
- CI: `relay-ci` also runs when `src/share-contract.ts`, `tests/fixtures/share-contract/**` or `src/web/share/**` change; the relay deploy workflow builds `dist-share/` before planning and deploying.

## Phase 2 (not in this change)

Restricted links that require reviewers to sign in with specific accounts; reviewers seeing each other's comments; author replies and "addressed" status visible to reviewers; email notification on new comments; drawing earlier-version comments re-anchored on newer versions in the viewer; live push instead of polling.
