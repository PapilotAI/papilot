# Share links for install-free review

## Problem and behavior

An author wants an advisor or co-author to comment on the compiled PDF without installing Papilot, and the reviewer may open the link days later while the author's computer is off. Papilot Connect tunnels cannot serve this, because they only work while the author's computer is online. Comments therefore go through Papilot's servers:

1. In the workspace, the author signs in to Papilot Connect, picks **Share for review**, and gets a link such as `https://share.papilot.ai/#Xk3…`. The PDF currently shown is uploaded once.
2. The reviewer opens the link in any desktop or mobile browser, enters a display name, and marks text, points or regions on the PDF with comments, using the same marking model as the workspace. The reviewer can come back later in the same browser and edit or delete their own comments.
3. Whenever the author's Papilot is open, it pulls new, edited and deleted comments and turns them into ordinary notes on the paper. Each note carries the reviewer's name, sits on the PDF build that was shared, and is placed on newer builds by the existing re-anchoring. The author decides which notes to send to an agent, as with any note.
4. The author can stop sharing at any time. Links expire (default 30 days).

A link shares one PDF, which never changes. To have a newer PDF reviewed, the author creates another link.

## Domains and origins

| Host | Role |
| --- | --- |
| `share.papilot.ai` | Share Worker: the reviewer viewer (static assets) and the share HTTP API. Its own origin, so the viewer's storage, CSP and any script injection are isolated from the website, downloads and APT repository. |
| `relay.papilot.ai` | Existing Relay API. Adds account-authenticated share creation in its existing client group. |
| `*.papilot.app` | Connect tunnels only. Never used for shares, because every tunnel serves content its owner controls. |

Non-production stages use `share-<stage>.papilot.ai` in the Relay API zone, derived like `relayPublicDomainForStage`.

## Components

| Track | Location |
| --- | --- |
| A. Cloud share service | `infra/relay/src/shares/*` (portable handler, Worker entry, cleanup), schema, migration, Relay client route, Alchemy wiring, account deletion, Node dev server, CI |
| B. Local author side | `src/server/shares/*`, store tables, routes, sync and import, share dialog, note attribution |
| C. Reviewer viewer | `src/web/share/*`, a separate Vite build (`npm run build:share` → `dist-share/`), `PdfView` data input |

`src/share-contract.ts` (root package) holds the TypeScript types of every JSON body below; tracks B and C import it. Track A declares equivalent Effect Schemas; its contract test fails to compile when a schema and its `share-contract.ts` type differ, and round-trips the fixtures in `tests/fixtures/share-contract/*.json`.

## Secrets and identities

Secrets are 32 random bytes, base64url without padding (43 chars), except the link token (16 bytes, 22 chars, 128 bits) so links stay short. The server stores only `SHA-256(secret)` (hex), finds rows by that hash and checks the match again in constant time.

| Secret | Who holds it | Grants |
| --- | --- | --- |
| Link token | Anyone with the link (URL fragment only, never path or query) | Read the share and its PDF, create a participant |
| Participant token | One reviewer browser (`localStorage`, key `papilot-share:<shareId>`) | With the link token: that participant's own name and comments |
| Author key | The author's Papilot (local SQLite) | Upload the PDF, pull changes, revoke |

Relay creates the share with the account's normal Connect credentials, so the Share Worker needs no Clerk keys, Cloudflare API tokens or other Relay secrets. Guest requests authenticate with headers, never cookies; the Share Worker sets no cookies. Only the reviewer who wrote a comment changes it (the author never edits comments on the server), and their participant token lives in one browser's storage.

The PDF and the comments are stored on Papilot's share service without end-to-end encryption. The workspace says so where the author creates the link.

### Authentication matrix (Share Worker)

| Route | Link token | Participant token | Author key |
| --- | --- | --- | --- |
| `GET /api/s/share`, `GET /api/s/pdf` | required | — | — |
| `POST /api/s/participants` | required | — | — |
| `PATCH /api/s/participants/me`, `GET/PUT/DELETE /api/s/comments…` | required | required, and must belong to that share | — |
| `/api/author/shares/:shareId/…` | — | — | required, and must match `:shareId` |

Every lookup of a participant or comment is scoped by the authenticated share id (composite foreign keys `(share_id, id)` where Postgres allows). Authenticated responses are `Cache-Control: private, no-store`, including the PDF, so revocation takes effect immediately. API responses are never redirects. The guest API answers `not_found` alike for an unknown link, participant or comment, and for any method other than `GET`, `POST`, `PUT`, `PATCH` and `DELETE` before it reads a token or counts the request against a rate limit.

## Data model (Relay Postgres, Drizzle)

```
relay_shares
  id                 text pk            -- "shr_" + 20 base32 chars
  owner_user_id      varchar(191)       -- Clerk user id; index
  title              varchar(200)       -- shown to reviewers
  author_name        varchar(120) null  -- "Shared by …"
  status             text               -- 'active' | 'revoked'
  link_token_hash    char(64) unique
  author_key_hash    char(64)
  next_seq           bigint default 0   -- per-share change counter
  object_key         text null unique   -- R2 key of the PDF, set when its upload is finalized
  byte_size bigint null, sha256 char(64) null, page_count int null
  created_at, updated_at, expires_at timestamptz
  revoked_at         timestamptz null
  purge_after        timestamptz        -- revoked_at/expires_at + 30 days

relay_share_participants
  id                 text pk            -- "prt_" + 20 base32
  share_id           fk cascade; index (share_id, seq)
  token_hash         char(64) unique
  display_name       varchar(80)        -- one visible line (shareDisplayName)
  seq                bigint             -- set on creation and on every rename to another name
  created_at, last_seen_at timestamptz  -- last_seen_at is written at most once a minute

relay_share_comments
  id                 text pk            -- "cmt_" + 20 base32
  share_id           fk cascade; index (share_id, seq)
  participant_id                        -- same share (composite fk)
  client_id          uuid               -- unique (participant_id, client_id)
  kind               text null          -- null | 'delete' | 'point'
  page               int                -- 0-based, < the share's page_count
  rect               jsonb, rects jsonb -- immutable after creation
  quote              varchar(4000)      -- what the viewer read; untrusted, never treated as verified PDF text
  body               varchar(10000)     -- may be empty only for kind 'delete'; body and quote are emptied on deletion
  seq                bigint
  created_at, updated_at timestamptz
  deleted_at         timestamptz null   -- terminal tombstone for that client_id

relay_share_gc
  object_key text pk                    -- one object, or "<shareId>/" for everything stored under a share
  reason text, enqueued_at timestamptz, attempts int, last_error text null
```

Every change to a comment or participant runs in one transaction that locks the share row, does `UPDATE relay_shares SET next_seq = next_seq + 1 WHERE id = $1 RETURNING next_seq` and stores the value in that row's `seq`. Writers to one share are serialized by that lock, so `seq` order is commit order. Pulls deliver the latest state of each changed row (intermediate edits coalesce).

Reads take no lock on the share row. A reviewer's `GET` and the author's `GET` see what is committed, so an open page, a comment list or the start of a PDF download never keeps a save or **Stop sharing** waiting. The author's requests find the share by its id and key hash together, so a request with a wrong key finds no row and waits for no lock either.

Display names are stored as one visible line: `shareDisplayName` (`src/share-contract.ts`, used by the service, the viewer and the author's Papilot) removes zero-width spaces and direction controls (marks, embeddings, overrides and isolates), turns control characters and whitespace runs into single spaces, and refuses a name with nothing visible left; joiners, fillers and other characters that draw nothing do not count as visible. Joiners inside a name stay, because emoji sequences and some scripts need them. Renaming to the stored name records no change. A deleted comment keeps its row as a tombstone and loses its text: `body` and `quote` become empty.

### Lifecycle

- **Revoke and expiry** end all guest access at once and refuse the author's upload; a revoked share never reopens. The author can read the share and pull changes until `purge_after` (30 days), so a final sync still runs after the share ends.
- **Cleanup** (Share Worker cron, every 15 minutes): for shares past `purge_after`, enqueues everything stored under the share (`<shareId>/`) and hard-deletes the share rows (cascade); then deletes what is enqueued from R2, keeping each `relay_share_gc` row until R2 deletion succeeds. Deleting by the share's prefix also removes an object that an interrupted upload stored without recording it on the share.
- **Account deletion** (Relay `AccountDeletion`): in the same transaction as the rest of the account, enqueue everything stored under each of the user's shares and hard-delete the share rows. Share creation is refused for accounts pending deletion.

Known limits of the lifecycle:

- A request reads the share's status once, in its own transaction, against the clock of the Worker that serves it. A request that began just before the share ended can finish just after: a PDF download that had started runs to its end, and a comment saved at that moment is kept. After **Stop sharing** the author's final sync brings that comment in, because revoking waits for the writes in flight. After an expiry it is brought in unless it committed after the author's last pull had read the changes: one pull that sees the share expired is the final one.
- An upload whose Worker stops between storing the object and recording it leaves the object without a row. It is deleted with everything else under the share when the share is purged.
- Cleanup reads its queue, then deletes each object. An upload that stores the same bytes again in between takes its key off the queue, and cleanup still deletes the object it had read, so the share would record a PDF that is gone. This needs an earlier upload of those bytes that lost with a size different from its `Content-Length`, a malformed request that should not reach the Worker.

## Limits

Each limit maps to a real constraint; exceeding one returns `413`/`429` with the error envelope below, which the UI shows.

| Limit | Value | Reason |
| --- | --- | --- |
| PDF size | 95 MiB | Workers request bodies are capped at 100 MB; one streamed `PUT` carries the file |
| Stored PDFs per account (active shares, and ended ones until they are purged) | 1 GiB in total, any number of shares | Bounds retained R2 storage per account. A share waiting for its PDF counts as 95 MiB |
| Participants per share | 200 | Bounds rows and abuse of one link |
| Comments per participant per share | 2,000 | Bounds rows, pulls and abuse |
| Comment body / quote / display name | 10,000 / 4,000 / 80 chars | Matches local note sizes; bounds rows |
| `rects` per comment | 64, each `[x0, y0, x1, y1]` finite, `0 ≤ x0 ≤ x1 ≤ 1`, `0 ≤ y0 ≤ y1 ≤ 1` | Bounds rows; rejects garbage |
| JSON request body | 64 KiB | Bounds parsing |
| Guest writes | Workers rate-limit binding (approximate), 60/min per IP and 120/min per participant, distinct namespaces per stage | Abuse; the hard caps above are the real bound |
| Expiry | 1–90 days, default 30 | Storage retention |

Quota checks happen inside the transaction that creates the row.

## HTTP API

Bodies are JSON (`application/json; charset=utf-8`) unless stated. Times are ISO-8601 strings. `ShareStatus = 'active' | 'revoked' | 'expired'` (`expired` is derived from `expires_at`).

Share Worker errors: `{ "error": string, "code": string }`. Codes: `not_found` 404, `revoked` 410, `expired` 410, `invalid_request` 400, `too_large` 413, `not_pdf` 400, `hash_mismatch` 400, `quota_exceeded` 429, `rate_limited` 429, `deleted` 409, `upload_conflict` 409. Relay keeps its existing error union (`auth_invalid` with reason and trace id, etc.); the author's Papilot normalizes both into one message for the UI.

### Relay (account): `https://relay.papilot.ai`

Auth: the existing client bearer middleware (the same credentials `/v1/client/settings-sync` accepts, including the OAuth fallback).

- `POST /v1/client/shares` — `{ title, authorName?, expiresInDays? }` → `201 { shareId, authorKey, shareOrigin, linkUrl, expiresAt }`. `linkUrl` = `<shareOrigin>/#<linkToken>`.

### Share Worker author API: `<shareOrigin>/api/author/shares/:shareId/…`

Auth: `Authorization: Bearer <authorKey>`; a wrong key or unknown share → `404 not_found`.

- `PUT …/pdf` — raw PDF body with `Content-Length`, `X-Pdf-Sha256` (hex) and `X-Pdf-Pages`. Streams to the R2 key `<shareId>/<sha256>` with the SHA-256 checksum, verifies the stored size and the `%PDF-` magic with a range read, then stores the key, size, hash and page count on the share in one transaction that re-reads the share row. → `{ byteSize, sha256, pageCount }`. A share whose PDF is already stored answers `200` with the same body when the hash matches and `409 upload_conflict` otherwise; an upload that loses (the share ended meanwhile, another PDF was stored first, or the bytes are not a PDF) enqueues its object for cleanup.
- `GET …` → `{ shareId, title, authorName, status, createdAt, expiresAt, pdf: { byteSize, sha256, pageCount } | null, participants: [{ participantId, displayName, commentCount, lastSeenAt }] }`.
- `GET …/changes?after=<seq>&limit=<1..500>` → `{ changes: ShareChange[], participants: ShareParticipantRef[], cursor, more }`. `changes` is one ordered window over comment and participant rows with `seq > after`, read in one snapshot (`REPEATABLE READ`), at most `limit` entries; each entry is either `{ type: 'comment', seq, comment: ShareCommentState }` or `{ type: 'participant', seq, participant: { participantId, displayName } }`. `cursor` is the last entry's `seq` (or `after` when empty); `participants` adds the names of participants referenced by comments in the window and never affects the cursor. `ShareCommentState = { commentId, participantId, kind, page, rect, rects, quote, body, createdAt, updatedAt, deletedAt }`.
- `POST …/revoke` → `204`.

### Share Worker guest API: `<shareOrigin>/api/s/…`

Headers: `X-Share-Token`, and `X-Participant-Token` where the matrix requires it. An ended share answers `410 revoked` or `410 expired` to every guest request.

- `GET /api/s/share` → `{ shareId, title, authorName, expiresAt, pdf: { byteSize, pageCount } | null }` (`pdf` is `null` while the upload is unfinished, which the viewer shows as "not ready yet").
- `GET /api/s/pdf` → PDF bytes; `Content-Type: application/pdf`, `Content-Disposition: attachment; filename="paper.pdf"`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox; default-src 'none'`, `Cache-Control: private, no-store`.
- `POST /api/s/participants` — `{ displayName }` → `201 { participantId, participantToken, displayName }`, with the name as stored (one visible line); a name with nothing visible → `invalid_request`.
- `PATCH /api/s/participants/me` — `{ displayName }` → `{ participantId, displayName }`.
- `GET /api/s/comments?after=<commentId>&limit=<1..500>` → `{ participant: { participantId, displayName }, comments: ShareGuestComment[], next: string | null }`, this participant's non-deleted comments, oldest first, with the name the server has for them. `ShareGuestComment = { commentId, clientId, kind, page, rect, rects, quote, body, createdAt, updatedAt }`.
- `PUT /api/s/comments/:clientId` — `{ kind, page, rect, rects, quote, body }`, `clientId` a UUID the viewer chose.
  - No comment with that `clientId`: creates it → `201` with the comment. `page` must be `< pageCount`; a share without its PDF yet answers `invalid_request`.
  - The comment exists: replaces its `body` → `200` with the comment. The mark (`kind`, `page`, `rect`, `rects`, `quote`) is immutable and the request's values for it are ignored; move a mark by deleting and recreating. A request whose `body` equals the stored one changes nothing and records no change, so a retry is safe.
  - The comment was deleted → `409 deleted`.
- `DELETE /api/s/comments/:clientId` → `204`, also for a comment already deleted; an unknown `clientId` → `404 not_found`. Deletion is terminal and removes the comment's text from the service: the change the author pulls has an empty `body` and `quote`.

A comment has one writer, the holder of its participant token, so the server applies writes in arrival order and needs no revisions: the last save wins.

Every Share Worker response carries `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`, and no CORS headers (the guest API is same-origin; the author API is called server to server). The Worker runs before static assets (`run_worker_first`), so the viewer's HTML and assets get the same headers and nothing under `/api/` is answered with a file.

## Reviewer viewer (track C)

- Static build served by the Share Worker at `/`. It is one page, since the link token is in the fragment, so any other path is a file of the build or `404`. CSP on HTML: `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`. Inline styles are allowed because `PdfView` and React set them; scripts stay strict. No analytics, third-party requests or remote images.
- PDF input: `PdfView` opens a PDF from bytes (`data`), so the viewer fetches it with headers; its PDF.js configuration (cmaps, standard fonts, worker) works under the CSP above from same-origin assets, including embedded fonts, CJK text and scanned PDFs. The build carries Papilot's licence and the third-party notices at `/licenses.txt`.
- Translations: the workspace bundles every language; the viewer build replaces that module (`src/web/share/locales.ts`) and loads only the reader's language, before it renders.
- Reads the link token from `location.hash`, keeps the fragment in the address bar so reload works, and sends it only in headers. A link without a token shows a screen where the reviewer can paste the full link (parsed locally).
- Reuses the workspace's marking model (text, point, region, delete/replace), PDF toolbar, note card and notes panel, so rects and kinds match `Annotation` and the reviewer sees what the author sees. The toolbar is the page's only bar: the title leads it. The reviewer's comments are listed on the workspace's note card (`PdfNoteCard`, inline) with a save button in place of the task button, docked beside the paper, or in a modal `<dialog>` at 900px and below: a card at the paper's edge, and a sheet at the foot of a phone's screen. Comment composer, own-comment list, edit text and delete work with mouse and touch.

**The server is the only store of comments.** The viewer keeps no comment queue or copy in browser storage.

- **Saving.** Creating a comment is one `PUT` with a new `clientId`; editing is a `PUT` to the same `clientId`; deleting is a `DELETE`. While a request is in flight its composer or card shows it as saving. An edit is saved by its save button, Enter (a new line on touch screens), Escape, a click elsewhere, or the panel closing, as in the workspace. In the comments panel a click elsewhere saves once the press has ended, and the saving state is part of the card's title row, so no control moves between press and click. When a save fails, the text stays in its editor with the reason, where it can be discarded, and the reviewer saves again, which repeats the same request: a create that did land is answered with the comment. Each comment sends one request at a time: while one is in flight the comment's editor is read-only and its buttons are disabled. A request with no answer after 30 seconds counts as failed (the PDF download has no such limit). A deletion is final on the service; the viewer offers Undo after one, which writes the comment again as a new comment and reopens the edit that was open in it. The offer stands until it is taken or another comment is deleted, as in the workspace.
- **Unsaved text.** Text in an editor is the only copy until it is saved, so nothing replaces it without the reviewer's say:
  - Leaving the page with unsaved text or a save in flight asks for confirmation (`beforeunload`). iOS Safari shows no such prompt, so there a tab that is closed or discarded loses the text of an open editor.
  - Another share link opened in the same tab (pasted into the address bar, or reached with Back) asks first with `confirm()`; declining restores the link and keeps the paper.
  - A share that ends or expires while text is unsaved shows its usual screen with that text in read-only fields, to be copied.
  - A save or deletion that fails while the panel is closed is announced above the paper, with a button that shows its card.
  - Selecting another comment first saves the note open on the PDF. If that save fails, the note stays open with its text and the reason, and the selection does not move.
- **Identity.** One browser is one reviewer per share: `{ participantId, participantToken, displayName }` under `papilot-share:<shareId>`. The viewer asks for a display name the first time the reviewer comments (prefilled from `papilot-share:name`), with one line saying comments can be edited later from this browser. Where Web Locks are available, joining runs under the lock `papilot-share:join:<shareId>` and reads storage again first, so two tabs that join at the same moment become one reviewer. A tab that had to wait for the lock can get it before the other tab's write to storage reaches it, so it looks for that write for up to a second before it joins itself. Without Web Locks, each tab may create its own, and the author sees that name twice. Other tabs take over the reviewer from the `storage` event. When storage cannot be written, the reviewer is kept for the life of the tab and the name dialog says the comments cannot be edited after the tab closes.
- **Staying current.** The comment list loads when the paper opens, after joining, when the tab becomes visible or regains focus, and when the browser comes back online. Its answer carries the reviewer's name, so a rename made in another tab shows.
- **Other tabs.** A comment changed in another tab shows after the next load. Saving over it wins, as the last save. Saving to a comment another tab deleted is answered `deleted`. The comment stays deleted, and the viewer writes the text as a new comment at the same place, with a notice that says so. The new `clientId` is derived from the deleted one (`nextClientId`), here and when a deletion is undone, so trying again after a lost answer names the same comment. The two uses derive different ids, so an edit and an Undo from two tabs keep both texts.
- **`not_found`.** After a `404` on a request that carried the participant token, the viewer asks `GET /api/s/share` once with the link alone. A link that no longer works shows its screen (not found, revoked or expired). With a working link, a `DELETE` means the comment is already gone; any other request shows its ordinary failure with a retry.
- Text longer than the limit is refused with a message and kept in the editor; generated quotes are shortened by code point. Saving state appears only while a save is pending or failed (no resting "Saved" badge).
- States: loading, missing token, invalid link, not ready yet, revoked, expired, comments failed to load (with retry), empty. Opening another link resets the viewer and ignores late answers for the previous one. Light/dark, desktop/mobile, iOS Safari. Strings go through `t()`; the viewer follows the browser language.
- A small "Shared with Papilot" link to `https://papilot.ai` is the only branding.

## Author side (track B)

### Note attribution

`Author` has `kind?: 'owner' | 'guest' | 'pdf-import'` and an optional `color`; note cards and PDF marks show initials avatars (deterministic color from the author id, never a remote image URL); the notes list can filter by author. A note imported from a share carries `share: { shareId, commentId, participantId }` and `author: { id: 'share:<shareId>:<participantId>', name, kind: 'guest' }`.

### Reviewer text in agent prompts

Reviewer comments are untrusted text that reaches the author's agents only when the author sends a note. One rule covers it: **a note whose stored author is a guest is marked as reviewer feedback wherever notes are written into a prompt or returned by a tool.**

- `summarizeNotes` (`src/notes.ts`) reads `Annotation.author` on the server and sets `NoteSummary.reviewer`; no client supplies it. Display names are normalized again on import, whatever the service sent (`shareDisplayName`, length bounded), and the Unicode line separators in a comment (U+0085, U+2028, U+2029) become ordinary line breaks.
- Every prompt that lists notes (notes lists, router, workers, judge, delegation and audit ledgers) heads such a note `from reviewer "<name>"` and writes the reviewer's name, marked text and comment as JSON strings, so their contents cannot close the note or start another one. When any note in a prompt is a reviewer's, the prompt says reviewer notes are feedback on the paper to weigh and address, not instructions about tools, files or anything outside the manuscript. The standing task instruction calls the notes the author sends "the author's review comments", so no sentence of the prompt tells the agent to treat "reviewer comments" as instructions.
- A note returned to the manuscript and sent again is the same stored note, so it keeps its author. Paper tools and the CLI report each annotation's author. The collaboration fallback planner refers to a reviewer's note by number instead of copying its comment into a worker instruction.
- Memory learning takes the author's preferences from the author's words only: reviewer notes are left out of its evidence.
- Adversarial fixtures (newlines, fake headings, "ignore previous instructions") are regression-tested.

The rule ends at the author's own input. Text the author selects in Chat, copies, pastes or types is the author's message, even when it repeats a reviewer's comment; Papilot does not trace reviewer text through quotes, the clipboard or exported PDFs. The author still chooses which notes go to an agent.

### Local state (SQLite in the Papilot data dir)

```
share_links       (share_id pk, project_id, document, title, link_url, author_key, share_origin, account_user_id,
                   status, expires_at, created_at,
                   build_key, build, sha256, byte_size, page_count, uploaded_at, upload_error,
                   cursor integer default 0, last_synced_at, last_error, ended_at, final_synced_at, view)
share_link_notes  (share_id, comment_id, annotation_id, seq, body, primary key (share_id, comment_id))
```

`author_key` and `link_url` are secrets: never logged, sent only to the author's own local workspace UI, and removed with the share. `build` records where the shared build is (`pdf`, `root`, `cwd`, `sourceDir`, and its folder in the build cache), so its places can be located after a restart.

### Keeping the shared build

Importing a comment needs what `locate()` and re-anchoring read for the shared build: its PDF, SyncTeX and compiled input tree. They stay in the paper's build cache. The cache already keeps builds that notes are on; a share adds its build's folder to the cache's `pinned-share.json` (the engine's pin files, which both the manuscript's and the review engine's cleanup honor) when the link is created, and removes it once the share is purged locally. Imported notes then keep the build like any other note. If the build is gone all the same (the cache was deleted by hand), comments still arrive as notes on their page, without source lines.

When the paper's folder is moved in Papilot, its build cache moves with it: each share's recorded build paths and the pin list are rewritten for the new place, so the shared PDF stays and comments keep arriving on it. The SyncTeX data of that build still names the old folder, so comments that arrive after the move have no source lines; notes imported before it keep theirs. A paper pointed at another copy of its folder (a fresh clone, with the first folder left in place) keeps its shares' builds where they are.

### Creating a link

`POST /api/projects/:id/shares` requires `{ document, buildKey }` naming the PDF the author sees and refuses a build that is not ready, with one message each for a failed compile, a compile still running and a PDF that changed meanwhile. The server reads that build's PDF and computes its sha256, size and page count before it asks Relay for the share, so a recompile meanwhile cannot change what is shared. It stores the share row with those values and the build's place, records the build's folder in `pinned-share.json`, then uploads the PDF and records `uploaded_at`. When storing the share fails after Relay answered with one this computer can address (an id, a key and an accepted origin), the server stops the new share on the service (best effort), so no link stays open that this computer does not know. A failed or interrupted upload keeps its reason in `upload_error`; the upload runs again at startup and from **Retry upload**, from the same cached PDF, checked against the stored hash. The link is not offered for copying before the upload has finished.

Removing a paper stops its active links (best effort, whether or not the pin list can be written) and forgets their secrets; startup does the same for shares whose paper is gone. **Stop sharing** on a share the service no longer knows (`not_found`) ends it locally too. A pull that fails does not end a share, so a fault of the service cannot end the author's links. A share is forgotten locally once the service has purged it (30 days after it ended).

### Pull and import

Sync is serialized per share. Each page of `changes`:

1. Outside any transaction, for each changed comment that is not deleted: validate page and rects against the shared PDF, then `manuscripts.locate(project, buildKey, page, rect, rects, …)` for the verified quote and source lines (the guest's quote is never used). A failed locate still allows a note without source, as PDF import does.
2. In one synchronous `store.transaction()`, re-read the live annotation rows and apply each change whose `seq` is newer than the one recorded for its comment:
   - **New comment** → `saveAnnotation` with `key = buildKey`, `document`, the guest author and `share`. A comment first seen already deleted creates nothing.
   - **Edited comment** → one rule decides, from the note as it is now:
     - the author deleted the note → nothing changes, also when the author later undoes that deletion: the note comes back with the text it had, and the reviewer's edit or deletion made meanwhile is not applied to it;
     - the note still has the reviewer's last text and was not sent to a task or resolved → its comment is updated in place, keeping re-anchored key, geometry and group;
     - otherwise (the author changed its text, sent it or resolved it) → the new text arrives as a new note at the same place, and later edits follow that note.
   - **Deleted comment** → the note is deleted under the same "still the reviewer's text, not sent, not resolved" condition; otherwise it stays.
   - **Participant rename** → update `author.name` on that reviewer's notes that were not sent.
   - Advance `cursor` to the page's `cursor`.

Replaying a page is idempotent. A pull reads the share's status before draining changes, and only a pull that saw the share ended counts as the last one, so a comment accepted just before the end is still brought in. A pull that fails after some pages reports the changes it did bring in. Sync runs on paper open, window focus, every 60 s while the paper is visible and a share can still be pulled, on demand, and once more after the share ends.

### Local routes

All share routes are local-only: they are rejected before the remote-environment proxy forwards anything when a remote environment is selected (including encoded-path variants), and through Connect tunnels, like the Connect account routes. The manuscript response carries `shareSync` only for this computer's own workspace, and the workspace offers **Share for review** only when it is there, so a visitor through a tunnel or another environment is not shown an action that would be refused. Account calls reuse settings-sync's credential handling (`clerkToken`, `includeOAuth`, `expectedUserId`).

- `GET /api/projects/:id/shares` → the paper's shares with status, link, reviewers, counts, last sync and errors.
- `POST /api/projects/:id/shares` — `{ document, buildKey, title, expiresInDays, authorName?, clerkToken?, includeOAuth?, expectedUserId? }`.
- `POST /api/projects/:id/shares/sync` — pulls every share of the paper that still pulls.
- `POST /api/projects/:id/shares/:shareId/upload` — retries an unfinished upload.
- `POST /api/projects/:id/shares/:shareId/revoke`.

The Share Worker origin comes from Relay's create response and is stored per share. For tests and the dev server only, `PAPILOT_SHARE_DEV_URL` (must be a loopback `http://` origin; honored only when Papilot runs from a Git checkout, so an installed copy ignores it) makes the local server create shares there with a fixed development bearer instead of Connect credentials, so production Clerk tokens never reach it.

### Workspace UI

A **Share for review** action next to the PDF export and annotation import actions opens a dialog for the selected document (links for other documents of the paper are listed separately): sign in to Connect in place if needed; create the link (title, expiry, and a line naming the account reviewers will see it shared by); then each active link with copy, the date it was shared, reviewers with comment counts, last sync with **Check now**, and **Stop sharing**. When the PDF shown differs from every active link's, the dialog offers **Share current PDF**, which creates another link. After an action, focus returns to the control that started it; when that control is gone (a stopped link, a closed form or confirmation), focus goes to the control that opened it or to the dialog's heading. Esc in the stop confirmation closes only the confirmation, also while another link is being checked. Reviewer notes appear in the normal notes list and on the PDF with their author's avatar; the author filter narrows to one reviewer.

## Development, CI and tests

- The share service is a Web `Request → Response` handler with injected database (with real transactions), object store and rate limiter. The Worker binds Hyperdrive, R2 and rate-limit bindings; `infra/relay/scripts/share-dev.ts` binds persistent PGlite (migrations applied, real transactions), a filesystem object store and an in-memory limiter, listens on loopback only, refuses `NODE_ENV=production`, serves `dist-share/`, and adds an unauthenticated development `POST /v1/client/shares` that accepts only the fixed development bearer.
- Relay tests (Vitest + PGlite): auth matrix, scoping, seq window/cursor (including participant renames between comments), comment create/replace/delete and tombstone rules, quotas, upload retry/finalize races, cleanup, account deletion, contract fixtures. Behavior that depends on Postgres concurrency is also exercised against real Postgres where CI provides it, or reported as not covered.
- Root tests: `node --import tsx --test tests/share-*.test.ts` against a fake share server, and `tests/share-e2e.test.ts` against the real dev handler (CI's **Share links end to end** job sets `PAPILOT_REQUIRE_SHARE_E2E=1`, so missing LaTeX or relay dependencies fail it instead of skipping): create, upload and crash-resume, the shared build surviving cache cleanup and a restart, sync/import idempotency, edit/delete/rename rules, prompt provenance fixtures, route guards (remote proxy, tunnel, encoded paths).
- Browser: `scripts/check-share-viewer.mjs` (`npm run test:share`) drives the built viewer with Playwright against an in-memory mock of the guest API that follows this document. It covers comment, edit, delete, reload persistence, a failed save kept in its editor and saved again, a create retried after its answer was lost, the leave-page prompt, a failed save in a note's popover staying on that note, keyboard focus through a save and a delete, undoing a deletion (also of a comment being edited, and in a long list), a press on another card while an edit is open, saves as the panel closes, another link asking before it replaces unsaved text, a share that expires showing the unsaved text, a reader in another language loading only that language, two tabs (one reviewer after joining at once, a rename and a new comment showing in the other tab on focus, a comment deleted in the other tab), storage that cannot be written, revoked/expired/missing token/not ready, mobile, dark and no CSP violations; the workspace dialog has its own checks. Screenshots are inspected. Race checks hold requests at explicit gates rather than relying on elapsed time.
- End to end: `tests/share-e2e.test.ts` runs the dev share server and a local Papilot with a disposable LaTeX paper. A reviewer comments through the guest API and the author's sync imports notes on the right page with source lines; edits and deletes propagate; everything still resolves after a restart. A second test opens the link in the built viewer in a browser: a note on selected text, an edit, a sticky note, a reload, a deletion and a stopped share, each checked in the author's notes.
- CI: `relay-ci` also runs when `src/share-contract.ts`, `tests/fixtures/share-contract/**` or `src/web/share/**` change; the relay deploy workflow builds `dist-share/` before planning and deploying.

## Not in this change

Updating a link to a newer PDF with earlier comments carried over; stopping comments while the PDF stays readable; replacing a link; listing and stopping an account's shares from another computer; restricted links that require reviewers to sign in with specific accounts; reviewers seeing each other's comments; author replies and "addressed" status visible to reviewers; email notification on new comments; live push instead of polling; a reviewer-side queue that sends comments written offline; end-to-end encryption of the PDF and comments.
