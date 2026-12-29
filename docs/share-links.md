# Share links for install-free review

## Problem and behavior

An author wants an advisor or co-author to comment on the compiled PDF without installing Papilot, and the reviewer may open the link days later while the author's computer is off. Papilot Connect tunnels cannot serve this, because they only work while the author's computer is online. Comments therefore go through Papilot's servers:

1. In the workspace, the author signs in to Papilot Connect, picks **Share for review**, and gets a link such as `https://share.papilot.ai/#Xk3…`. The PDF currently shown is uploaded as the link's first version; later the author can add the PDF then shown to the same link as its next version.
2. The reviewer opens the link in any desktop or mobile browser, enters a display name, and marks text, points or regions on the PDF with comments, using the same marking model as the workspace. The comments are the reviewer's alone until they choose **Send**, which delivers them to the author together. The reviewer can come back later in the same browser, edit or delete their own comments, and send again. A reviewer who signs in with a Papilot account can do so from any device, and the author sees their verified email address ([Reviewer accounts](#reviewer-accounts)). Signing in is never required.
3. Whenever the author's Papilot is open, it pulls what reviewers sent (new, edited and deleted comments) and turns it into ordinary notes on the paper. Each note carries the reviewer's name, sits on the PDF build of the version it was written on, and is placed on newer builds by the existing re-anchoring. The author decides which notes to send to an agent, as with any note.
4. The author can stop sharing at any time. Links expire (default 30 days).

[Versions and review rounds](#versions-and-review-rounds) states the rules for a link's versions and for sending.

## Versions and review rounds

A link is one review of a paper. The paper changes during it, and a reviewer works on their comments before the author reads them. Two rules follow, and the sections below this one describe the service, the viewer and the author's side with both in place.

### A link has versions

- The author's Papilot uploads the PDF it shows as the link's next version: version 1 when the link is created, then **Update shared PDF** in the share dialog for each later one. The link does not change. A version's number never changes and its PDF is never replaced.
- The link opens on the latest version. A reviewer can open any earlier version: every version's PDF is kept until the link ends.
- A comment belongs to the version its mark was made on (`version`), on whichever version the reviewer had open. The service takes a comment on any version; it never refuses one because a newer version exists, so a reviewer who was writing while the author updated loses nothing.
- **Placements carry comments forward.** Only the author's computer can tell where a passage went: it has the sources and SyncTeX. When it uploads version *n*, and whenever it imports a comment made on a version before the latest, it finds where that comment's mark sits in the latest version with the re-anchoring the workspace already uses to show a note on a newer build, and stores that place with the service (`PUT …/versions/:n/placements`). The viewer shows a comment on the version it is on in three ways:
  - made on this version: at its mark;
  - made on another version and placed on this one: at its placement, labelled with the version it comes from;
  - neither: listed under "On other versions" without a mark on the page; choosing it opens the version it was made on.
- A placement is geometry only (`page`, `rect`, `rects`). The comment's text, its quote and its own mark do not change. A comment whose passage is gone has no placement.
- **Storage.** Every version counts toward the account's 1 GiB until the link ends. The service does not drop an earlier version's PDF when a newer one arrives. Dropping the ones nobody commented on would need the unsent comments counted, and then which versions still open would tell anyone with the link, the author included, that a reviewer was writing. An author who needs the room ends the link and creates another.

### A reviewer sends

- Saving a comment stores it with the service, as before: it is there after a reload and, for a signed-in reviewer, on every device. The author has nothing of it.
- **Send** (`POST /api/s/send`) delivers everything the reviewer has that the author has not, at once: new comments, changed text, deletions. Later work is again the reviewer's alone until the next send.
- The author's side sees only sent state. The change feed carries a comment as it was last sent, with `sentAt` and no other time. A reviewer first appears to the author (in the share dialog, in the feed) with their first send. Their name and account changes after that are not held back: they are who the reviewer is, not what they wrote.
- Nothing the author can read says when a reviewer opened the link, wrote, edited or deleted: no creation or edit time of a comment, no time a reviewer was last seen, no count of unsent work.
- A reviewer's own view says what is not sent: each comment is marked while the author does not have it as it is now, and the panel's foot counts what a send would deliver, says until when the link works, and has **Send**. Leaving the page asks first when this visit wrote, changed or deleted something that is not sent.
- A link that ends takes unsent comments with it: a guest request to an ended share is refused, so they can be neither read nor sent. The viewer shows the ones it has loaded on the ended screen so they can be copied.

### What changes where

**Service** (`infra/relay/src/shares/`).

```
relay_shares                 - object_key, byte_size, sha256, page_count (now per version)
relay_share_versions         share_id fk cascade, version int, primary key (share_id, version)
                             object_key text unique
                             byte_size bigint, sha256 char(64), page_count int, created_at
relay_share_comments         + version int                 -- the version the mark is on
                             + sent_body varchar(10000) null  -- what the author has; null: never sent
                             + sent_deleted boolean        -- the author has the deletion
                             + sent_at timestamptz null    -- when the author's copy last changed
                             seq becomes nullable          -- set by a send; null: the author has nothing
relay_share_placements       comment_id fk cascade, version int, primary key (comment_id, version)
                             page int, rect jsonb, rects jsonb
relay_share_participants     seq becomes nullable          -- null until the first send
```

- A comment is *pending* when the author's copy differs from the reviewer's: never sent and not deleted; sent with another `body`; or sent, deleted since, and that not sent. A comment deleted before it was ever sent is gone for both.
- `POST /api/s/send` (participant token or session; counted as a write): in one transaction under the share's row lock, each pending comment of the participant gets the next `seq`, `sent_body = body`, `sent_deleted`, `sent_at = now`; the participant gets a `seq` if it has none. → `{ sentAt, changes }`; with nothing pending `{ sentAt: null, changes: 0 }` and no change recorded. Repeating it is safe.
- Saving, editing and deleting a comment no longer touch `seq`. Deleting a comment the author has keeps `sent_body` until the deletion is sent; deleting one the author never had removes its text at once, as before.
- A claim or merge ([One account, one participant per share](#one-account-one-participant-per-share)) records a change for the author only for comments the author has and for participants the author has seen.
- `PUT /api/author/shares/:id/versions/:version/pdf` replaces `PUT …/pdf`, with the same headers and checks. `version` is the latest plus one: stores the file under `<shareId>/v<version>-<sha256>` (two uploads racing for one number cannot overwrite each other) and adds the version. A `version` that exists answers `200` with it when the hash matches and `409 upload_conflict` otherwise; a `version` further ahead is `invalid_request`. → `ShareVersion`.
- `PUT /api/author/shares/:id/versions/:version/placements` — `{ placements: [{ commentId, page, rect, rects }] }`, at most 100: upserts where comments made on other versions sit in `version`. `page` must be on that version; a comment of another share, or one made on `version` itself, is `invalid_request`. → `204`.
- `GET /api/author/shares/:id` → `versions: ShareVersion[]` in place of `pdf`; `participants` are those who have sent, with `commentCount` of sent comments not taken back, and no `lastSeenAt`.
- `GET …/changes`: a comment entry is `ShareCommentState` = the sent state, `{ commentId, participantId, version, kind, page, rect, rects, quote, body, sentAt, deleted }`.
- `GET /api/s/share` → `versions: [{ version, createdAt, pdf: { byteSize, pageCount } }]` in place of `pdf`.
- `GET /api/s/pdf?version=<n>` (default: the latest) → `404 not_found` for a version that does not exist.
- `PUT /api/s/comments/:clientId` takes `version` with the mark: the version must exist, and `page` must be on it.
- `GET /api/s/comments` → each comment with `version`, `sentAt`, `pending` and `placements: [{ version, page, rect, rects }]`; and `unsentDeletions`.

**Author's Papilot** (`src/server/shares/`, the share dialog).

- Local state: a share has rows per version (`share_link_versions`: version, build key, where the build is, sha256, size, pages, upload state), each version's build stays pinned while the share lives, and `share_link_notes` keeps each comment's version and mark and the latest version it was placed for.
- `POST /api/projects/:id/shares/:shareId/versions` — `{ document, buildKey }`: uploads the PDF shown as the next version, with the checks link creation has. After an upload, and after each pull, comments made on earlier versions that are not yet placed for the latest are placed and stored with the service; a comment the re-anchoring cannot find is recorded as tried.
- A comment is located on the build of its own version and becomes a note there, as before; the note's time is `sentAt`. The rules for edits and deletions apply to what was sent.
- Share dialog: a link says which version it shares; when the PDF shown is not the latest version, it says so and offers **Update shared PDF** on that link. Creating another link stays possible. Reviewers and counts are what was sent.

**Reviewer page** (`src/web/share/`).

- Opens on the latest version. With more than one version, the toolbar has a version menu. A newer version that appears while the page is open is announced with a notice that opens it; the page does not switch by itself.
- Comments and their marks follow the three cases above. A new comment is made on the version shown.
- Each pending comment says so on its card ("Not sent", or "Edited, not sent" for one the author has). The panel's one foot is, in this order: what a send would deliver with **Send**, when something is pending; else the sign-in hint; else the brand line. After a send it says so until something is pending again.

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
| Account session | A signed-in reviewer's browser (`localStorage`, key `papilot-share:account`) | With a link token: the name and comments of that account's participant on that share. Without a link token: the account's name and email, and signing out |
| Author key | The author's Papilot (local SQLite) | Upload each version of the PDF, say where earlier comments sit in a version, pull what reviewers sent, revoke |

Relay creates the share with the account's normal Connect credentials, so the Share Worker needs no Clerk secret keys, Cloudflare API tokens or other Relay secrets. For reviewer sign-in it knows two public values: the identity provider's address, which the stage's Clerk publishable key names, and an OAuth client id (`SHARE_OAUTH_CLIENT_ID`). Guest requests authenticate with headers, never cookies; the Share Worker sets no cookies. Only the reviewer who wrote a comment changes it (the author never edits comments on the server): their participant token lives in one browser's storage, or their account session stands in for it.

The PDF and the comments are stored on Papilot's share service without end-to-end encryption. The workspace says so where the author creates the link.

### Authentication matrix (Share Worker)

| Route | Link token | Participant token or account session | Author key |
| --- | --- | --- | --- |
| `GET /api/s/share`, `GET /api/s/pdf` | required | — | — |
| `POST /api/s/participants` | required | optional session: the participant is the account's | — |
| `POST /api/s/participants/claim` | required | session required; the participant token names the guest to take over | — |
| `PATCH /api/s/participants/me`, `GET/PUT/DELETE /api/s/comments…`, `POST /api/s/send` | required | one required: a token that belongs to that share, or a session, which stands for the account's participant on that share | — |
| `GET /api/account`, `DELETE /api/account/session` | — | optional session | — |
| `POST /api/account/session` | — | — (an authorization code and its PKCE verifier) | — |
| `/api/author/shares/:shareId/…` | — | — | required, and must match `:shareId` |

A request with both a session and a participant token is the account's, except on `claim`. A session that is unknown or has expired answers `signed_out` (401) on the routes that read it, after the link and the share's lifecycle are checked. A session header that is not a session token is ignored, like a malformed participant token: the request is the guest's, or nobody's.

Every lookup of a participant or comment is scoped by the authenticated share id (composite foreign keys `(share_id, id)` where Postgres allows). Authenticated responses are `Cache-Control: private, no-store`, including the PDF, so revocation takes effect immediately. API responses are never redirects. The guest API answers `not_found` alike for an unknown link, participant or comment, and for any method other than `GET`, `POST`, `PUT`, `PATCH` and `DELETE` before it reads a token or counts the request against a rate limit.

## Reviewer accounts

A reviewer never needs an account: the link and a display name are enough to comment, and those comments then belong to one browser. Signing in with a Papilot account (the Connect account) ties the reviewer to the account instead:

- **Any device.** A signed-in reviewer is the same participant in every browser that opens the link signed in. Comments written on a phone can be edited on a laptop, and clearing site data loses nothing.
- **A verified address.** The author sees the account's verified email address with the reviewer's name, so the name is more than what someone typed.

Nothing else differs. A signed-in reviewer sees and changes only their own comments, and a session opens no share without its link.

### Signing in

The viewer is a public OAuth 2.0 client of the account provider (Clerk): authorization code with PKCE (S256), scope `openid profile email`, under its own OAuth application, whose tokens Relay does not accept. The viewer loads no third-party script; it sends the browser to the provider and takes it back.

1. `GET /api/account` says whether sign-in is offered (`signIn`) and, when the request carries a session, whose it is.
2. The viewer makes a PKCE verifier and a `state`, keeps them with the link token in `sessionStorage` (`papilot-share:sign-in`), and navigates to `signIn.authorizeUrl` with `response_type=code`, `client_id`, `scope`, `state`, `code_challenge`, `code_challenge_method=S256` and `redirect_uri=<shareOrigin>/`. The link token is not sent anywhere: a fragment is not part of a request, and the stored copy brings it back.
3. The provider returns to `<shareOrigin>/?code=…&state=…`. The viewer checks `state`, puts the link back in the address bar (`history.replaceState`, which also takes the query out), and posts `{ code, verifier }` to `POST /api/account/session`.
4. The Share Worker exchanges the code at `<issuer>/oauth/token` (`grant_type=authorization_code`, `redirect_uri=<shareOrigin>/`, `client_id`, `code_verifier`; no client secret), reads `<issuer>/oauth/userinfo` with the access token, and discards the provider's tokens. It stores a session with the user id (`sub`), a display name (the account's `name`, else `preferred_username`, else the part of the email before `@`, else `Reviewer`, as one visible line) and the email address when the provider reports `email_verified: true` and it reads as an address by the rule the author's Papilot uses (`shareEmail`). It answers with the session token: 32 random bytes, stored as a hash like every other secret. A failed exchange is logged as the step and its status (`token answered 400`, `userinfo timed out`), never the provider's own text or anything the reviewer sent, so a wrong redirect URI or client id in the provider's settings can be told from a stale code.
5. The viewer keeps `{ sessionToken, name, email }` in `localStorage` (`papilot-share:account`) and sends the token as `X-Account-Session`. A session lasts 90 days. **Sign out** deletes it on the server and in the browser.

An authorization code is single-use, short-lived and bound to the verifier, which leaves the browser only in step 3, so a code seen in a URL or a log opens nothing. The Share Worker sets no cookie for any of this.

Where the deployment has no client id, `GET /api/account` answers `signIn: null`, the viewer offers no sign-in, and `POST /api/account/session` answers `not_found`. Sessions made before the client id was removed are still named by `GET /api/account`, so the viewer keeps them; they still open their participants, and can still be deleted. The client id must not be one of the clients whose tokens Relay accepts (`CLERK_ALLOWED_OAUTH_CLIENT_IDS`); the deploy guard refuses a stage that lists it in both.

### One account, one participant per share

A participant either has a token (a guest in one browser) or belongs to an account (`account_user_id`, no token). An account has at most one participant per share.

- **First comment while signed in.** `POST /api/s/participants` with a session creates the account's participant, with no token in the answer. If the account already has one on this share, that one is returned unchanged (200), so two devices that comment at the same moment become one reviewer.
- **Signing in after commenting** (`POST /api/s/participants/claim`, sent when a signed-in viewer opens a share on which the browser holds a guest): with the browser's participant token, the guest becomes the account's participant. It keeps its id, name and comments, sent or not, gets the account and its email, and loses its token. If the author has this reviewer (the guest has sent), its `seq` is set so the author sees the address. Otherwise nothing is recorded, and the author gets the reviewer with the address at their first send.
- **Signing in on a second device that also commented as a guest.** The account already has a participant, so the guest's comments move to it, sent or not, and the guest's row is deleted. Deleted comments move too, so their `clientId`s stay taken. A moved comment whose `clientId` the account's participant already uses gets a new random one. The author learns what concerns the comments they have: each comment the guest had sent gets a new `seq`, in the order of the old ones, and still reads as it was sent. If these are the first comments of the account's participant that the author gets, the participant gets a `seq` before them. What the guest had not sent stays unsent and goes with the account's next send, and a move of comments nobody sent records nothing. A move counts against the comment limit per participant like new comments do, deleted ones included: one that would take the account's participant past it is refused with `quota_exceeded` and changes nothing, so the browser stays the guest it was on this share. Without that, a guest filled and handed over again and again would put any number of rows on one share.
- A participant token that matches no guest of this share is ignored: the answer is the account's participant, or null when it has none. Sending `claim` again is therefore harmless.

`GET /api/s/comments` with a session whose account has no participant here answers `{ participant: null, comments: [], unsentDeletions: 0, next: null }` (and `invalid_request` to a bad `limit` or to any `after`, which could only name a comment of theirs); the other participant routes, `POST /api/s/send` among them, answer `not_found`.

Deleting the account (Relay `AccountDeletion`) deletes its sessions and takes the account and its email off its participants. A participant the author has gets a new `seq`, so the author's next pull shows the reviewer without an address; one that never sent gets none. Their comments stay with the papers, and no one can change or send them any more: what was not sent is never delivered and goes with the share.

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
  created_at, updated_at, expires_at timestamptz
  revoked_at         timestamptz null
  purge_after        timestamptz        -- revoked_at/expires_at + 30 days

relay_share_versions
  share_id           fk cascade
  version            int                -- 1, 2, … without gaps; primary key (share_id, version)
  object_key         text unique        -- R2 key of the PDF, "<shareId>/v<version>-<sha256>"
  byte_size bigint, sha256 char(64), page_count int -- what was uploaded
  created_at         timestamptz        -- when the upload was finalized

relay_share_participants
  id                 text pk            -- "prt_" + 20 base32
  share_id           fk cascade; index (share_id, seq)
  token_hash         char(64) null unique -- null: the participant is an account's
  account_user_id    varchar(191) null  -- Clerk user id; unique (account_user_id, share_id)
  account_email      varchar(320) null  -- the account's verified address when it took the participant
  display_name       varchar(80)        -- one visible line (shareDisplayName)
  seq                bigint null        -- null until the first send; after it, set on every rename to another name and when an account takes or leaves it
  created_at         timestamptz

relay_share_comments
  id                 text pk            -- "cmt_" + 20 base32
  share_id           fk cascade; index (share_id, seq)
  participant_id                        -- same share (composite fk)
  client_id          uuid               -- unique (participant_id, client_id)
  version            int                -- the version the mark was made on (composite fk to relay_share_versions); index (share_id, version); immutable
  kind               text null          -- null | 'delete' | 'point'
  page               int                -- 0-based, < that version's page_count
  rect               jsonb, rects jsonb -- immutable after creation
  quote              varchar(4000)      -- what the viewer read; untrusted, never treated as verified PDF text
  body               varchar(10000)     -- the reviewer's text as it is now; may be empty only for kind 'delete'
  seq                bigint null        -- set by a send; null: the author has nothing of this comment
  sent_body          varchar(10000) null -- the text the author has; null: never sent
  sent_deleted       boolean            -- the author has the deletion
  sent_at            timestamptz null   -- when the author's copy last changed: the time of that send
  created_at, updated_at timestamptz    -- the reviewer's own times; in no author response
  deleted_at         timestamptz null   -- tombstone for that client_id; cleared when the deletion is taken back

relay_share_placements
  comment_id         fk cascade
  version            int                -- primary key (comment_id, version): where the comment sits in that version's PDF
  page int, rect jsonb, rects jsonb     -- geometry only, as the author's Papilot found it

relay_share_sessions
  token_hash         char(64) pk
  user_id            varchar(191)       -- Clerk user id; index
  name               varchar(80)        -- one visible line, never empty
  email              varchar(320) null  -- verified address
  created_at, expires_at timestamptz    -- expires_at = created_at + 90 days

relay_share_gc
  object_key text pk                    -- one object, or "<shareId>/" for everything stored under a share
  reason text, enqueued_at timestamptz, attempts int, last_error text null
```

The share tables have one migration (`20261218181332_share_links`). The service was never deployed, so the migration was rewritten in place when versions and sending were added, and there is no data to carry over.

Every write to a share's comments or participants runs in one transaction that locks the share row, so writers to one share are serialized. Saving, editing and deleting a comment, and taking a deletion back, take no number: they change what the reviewer has. What the author is to see takes numbers from the share's counter (`UPDATE relay_shares SET next_seq = next_seq + n WHERE id = $1 RETURNING next_seq`) and stores them in the rows' `seq`, so `seq` order is commit order:

- A send takes one number for each pending comment of the participant, and one before them for the participant on its first send, and sets `sent_body = body`, `sent_deleted`, `sent_at` and `seq` in one statement. A comment is pending when it was never sent and is not deleted, was sent with another `body`, or was sent and deleted since without that being sent. Within a send the numbers follow the paper (version, page, then the comments' random ids), which says nothing about the order the reviewer worked in.
- A rename, a claim, a merge and an account deletion take a number only for participants and comments the author has ([One account, one participant per share](#one-account-one-participant-per-share)).

Pulls deliver the latest sent state of each changed row (a comment sent twice between two pulls arrives once).

Reads take no lock on the share row. A reviewer's `GET` and the author's `GET` see what is committed, so an open page, a comment list or the start of a PDF download never keeps a save or **Stop sharing** waiting. The author's requests find the share by its id and key hash together, so a request with a wrong key finds no row and waits for no lock either.

The author's side reads only sent state, and nothing that dates a reviewer's work:

- The change feed and the share summary are built from `seq`, `sent_body`, `sent_deleted` and `sent_at`. No author response carries a comment's `created_at`, `updated_at` or `deleted_at`, or a participant's `created_at`; the service keeps no time a reviewer was last seen. The summary lists reviewers by participant id, which is random.
- Placements are accepted for any comment of the share, whatever the reviewer has done with it since, so the answer says nothing either.
- Every version opens until the share is purged, whether or not anyone commented on it, so what the link shows of the versions says nothing about comments.

Display names are stored as one visible line: `shareDisplayName` (`src/share-contract.ts`, used by the service, the viewer and the author's Papilot) removes zero-width spaces and direction controls (marks, embeddings, overrides and isolates), turns control characters and whitespace runs into single spaces, and refuses a name with nothing visible left; joiners, fillers and other characters that draw nothing do not count as visible. Joiners inside a name stay, because emoji sequences and some scripts need them. Renaming to the stored name records no change. A deleted comment keeps its row as a tombstone and loses its text. One the author never had loses `body` and `quote` at once and never reaches the author. One the author has loses `body` at once, and `quote` and the author's copy (`sent_body`) when the deletion is sent. Until that send the reviewer can take the deletion back: `deleted_at` is cleared and `body` is set again, on the same row, so its id, mark, version, quote and placements are the ones the author has. With the text the author has (`body = sent_body`) nothing is pending, and the author never learns of the deletion.

### Lifecycle

- **Versions.** Every version keeps its file for as long as the share is stored. Adding a version changes nothing about the earlier ones, so a reviewer can open any of them and comment on it, and which versions open does not depend on anyone's comments. The files go together, when the share is purged or its account is deleted.
- **Revoke and expiry** end all guest access at once and refuse the author's uploads and placements; a revoked share never reopens. Unsent comments end with the share: they can be neither read nor sent. The author can read the share and pull changes until `purge_after` (30 days), so a final sync still runs after the share ends.
- **Cleanup** (Share Worker cron, every 15 minutes): deletes expired sessions; for shares past `purge_after`, enqueues everything stored under the share (`<shareId>/`) and hard-deletes the share rows (cascade: versions, participants, comments, placements); then deletes what is enqueued from R2, keeping each `relay_share_gc` row until R2 deletion succeeds. Deleting by the share's prefix removes the PDFs of all its versions and any object that an interrupted upload stored without recording it.
- **Account deletion** (Relay `AccountDeletion`): in the same transaction as the rest of the account, enqueue everything stored under each of the user's shares and hard-delete the share rows. Share creation is refused for accounts pending deletion. As a reviewer, the account's sessions are deleted and its participants on other people's shares lose the account and its email ([Reviewer accounts](#reviewer-accounts)); the rows of the shares it reviewed are locked first, so a send in flight has ended when the service decides which authors have seen the reviewer.

Known limits of the lifecycle:

- A request reads the share's status once, in its own transaction, against the clock of the Worker that serves it. A request that began just before the share ended can finish just after: a PDF download that had started runs to its end, and a send made at that moment is delivered. After **Stop sharing** the author's final sync brings it in, because revoking waits for the writes in flight. After an expiry it is brought in unless it committed after the author's last pull had read the changes: one pull that sees the share expired is the final one.
- An upload whose Worker stops between storing the object and recording it leaves the object without a row. It is deleted with everything else under the share when the share is purged.
- Cleanup reads its queue, then deletes each object. An upload that stores the same bytes for the same version again in between takes its key off the queue, and cleanup still deletes the object it had read, so the version would record a PDF that is gone. This needs an earlier upload of those bytes that lost and can win when sent again: one whose size differed from its `Content-Length` (a malformed request that should not reach the Worker), or one that finished while another upload of the account had just taken the last room, sent again after room was made (another share of the account was purged, or one that still waited for its first PDF ended).

## Limits

Each limit maps to a real constraint; exceeding one returns `413`/`429` with the error envelope below, which the UI shows.

| Limit | Value | Reason |
| --- | --- | --- |
| PDF size, per version | 95 MiB | Workers request bodies are capped at 100 MB; one streamed `PUT` carries the file |
| Stored PDFs per account (every version of every share, active or ended, until the share is purged) | 1 GiB in total, any number of shares and versions | Bounds retained R2 storage per account. A share waiting for its first PDF counts as 95 MiB. A later version must fit beside all the versions before it: none gives up its room before the share is purged |
| Participants per share | 200 | Bounds rows and abuse of one link |
| Comments per participant per share | 2,000, sent or not, deleted ones included | Bounds rows, pulls, one send and abuse |
| Comment body / quote / display name | 10,000 / 4,000 / 80 chars | Matches local note sizes; bounds rows |
| `rects` per comment or placement | 64, each `[x0, y0, x1, y1]` finite, `0 ≤ x0 ≤ x1 ≤ 1`, `0 ≤ y0 ≤ y1 ≤ 1` | Bounds rows; rejects garbage |
| Placements per request | 100 | Bounds one transaction; the author's Papilot sends the rest in further requests |
| JSON request body | 64 KiB; 1 MiB for a placements request | Bounds parsing. A hundred placements with all their rects do not fit in 64 KiB |
| Guest writes, sends included | Workers rate-limit binding (approximate), 60/min per IP and 120/min per participant (per account for a signed-in reviewer, on all of its sessions), distinct namespaces per stage | Abuse; the hard caps above are the real bound |
| Expiry | 1–90 days, default 30 | Storage retention |

Quota checks happen inside the transaction that creates the row. A version's size is checked against the account's storage before its bytes are taken, and again under the account's lock when it is stored.

## HTTP API

Bodies are JSON (`application/json; charset=utf-8`) unless stated. Times are ISO-8601 strings. `ShareStatus = 'active' | 'revoked' | 'expired'` (`expired` is derived from `expires_at`).

Share Worker errors: `{ "error": string, "code": string }`. Codes: `not_found` 404, `revoked` 410, `expired` 410, `invalid_request` 400, `too_large` 413, `not_pdf` 400, `hash_mismatch` 400, `quota_exceeded` 429, `rate_limited` 429, `deleted` 409, `upload_conflict` 409, `signed_out` 401, `sign_in_failed` 400. Relay keeps its existing error union (`auth_invalid` with reason and trace id, etc.); the author's Papilot normalizes both into one message for the UI.

### Relay (account): `https://relay.papilot.ai`

Auth: the existing client bearer middleware (the same credentials `/v1/client/settings-sync` accepts, including the OAuth fallback).

- `POST /v1/client/shares` — `{ title, authorName?, expiresInDays? }` → `201 { shareId, authorKey, shareOrigin, linkUrl, expiresAt }`. `linkUrl` = `<shareOrigin>/#<linkToken>`.

### Share Worker author API: `<shareOrigin>/api/author/shares/:shareId/…`

Auth: `Authorization: Bearer <authorKey>`; a wrong key or unknown share → `404 not_found`. An ended share answers `410 revoked` or `410 expired` to an upload and to placements, and still answers the two reads and `revoke` until it is purged.

- `PUT …/versions/:version/pdf` — raw PDF body with `Content-Length`, `X-Pdf-Sha256` (hex) and `X-Pdf-Pages`. `version` is the latest plus one, 1 for the first. Streams to the R2 key `<shareId>/v<version>-<sha256>` with the SHA-256 checksum, verifies the stored size and the `%PDF-` magic with a range read, then adds the version in one transaction that re-reads the share row. The versions before it stay as they are ([Lifecycle](#lifecycle)). → `ShareVersion = { version, createdAt, pdf: { byteSize, sha256, pageCount } }`.
  - A `version` that exists answers `200` with it when the hash matches and `409 upload_conflict` otherwise, so an upload whose answer was lost can be sent again. A `version` further ahead is `invalid_request`, and so is 0.
  - A later version that does not fit in the account's storage beside the versions before it → `429 quota_exceeded`, before the bytes are taken when it is known then.
  - An upload that loses (the share ended meanwhile, another PDF was stored as that version first, the account's storage filled up, or the bytes are not a PDF of the announced size) enqueues its object for cleanup. The key holds the hash, so a losing upload never touches the object of the one that won.
- `PUT …/versions/:version/placements` — `{ placements: [{ commentId, page, rect, rects }] }` → `204`: where comments made on other versions sit in `version`, as the author's Papilot found them. A place given again for the same comment and version replaces the stored one. More than 100 placements, or more than 64 `rects` in one → `413 too_large`. `invalid_request`: `version` does not exist, a `page` is not on it, a rect is not valid, a comment is named twice, is not of this share, or was made on `version` itself. One bad placement refuses the whole request. Any comment of the share takes a placement, whatever the reviewer has done with it since, so the answer says nothing about unsent work.
- `GET …` → `{ shareId, title, authorName, status, createdAt, expiresAt, versions: ShareVersion[], participants: [{ participantId, displayName, email, commentCount }] }`. `versions` is empty until the first upload has finished. `participants` are the reviewers who have sent, in the order of their ids; `commentCount` counts the comments a reviewer has sent and not taken back. `email` is the verified address of a signed-in reviewer's account, or `null`.
- `GET …/changes?after=<seq>&limit=<1..500>` → `{ changes: ShareChange[], participants: ShareAuthorParticipantRef[], cursor, more }`. `changes` is one ordered window over comment and participant rows with `seq > after`, read in one snapshot (`REPEATABLE READ`), at most `limit` entries; each entry is either `{ type: 'comment', seq, comment: ShareCommentState }` or `{ type: 'participant', seq, participant: { participantId, displayName, email } }`. A reviewer's entry comes before their first comment's. A comment entry can name another participant than an earlier one did: signing in moved the comment to the reviewer's account. A participant that was merged away is no longer listed. `cursor` is the last entry's `seq` (or `after` when empty); `participants` adds the names of participants referenced by comments in the window and never affects the cursor. `ShareCommentState = { commentId, participantId, version, kind, page, rect, rects, quote, body, sentAt, deleted }`: the comment as it was last sent, with the time of that send and no other time. A deletion has `deleted: true` and an empty `body` and `quote`.
- `POST …/revoke` → `204`.

### Share Worker guest API: `<shareOrigin>/api/s/…`

Headers: `X-Share-Token`, and `X-Participant-Token` or `X-Account-Session` where the matrix requires one. An ended share answers `410 revoked` or `410 expired` to every guest request.

- `GET /api/s/share` → `{ shareId, title, authorName, expiresAt, versions: [{ version, createdAt, pdf: { byteSize, pageCount } }] }`. `versions` is empty while the first upload is unfinished, which the viewer shows as "not ready yet". Every version listed can be opened.
- `GET /api/s/pdf?version=<n>` (default: the latest) → PDF bytes; `Content-Type: application/pdf`, `Content-Disposition: attachment; filename="paper.pdf"`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox; default-src 'none'`, `Cache-Control: private, no-store`. A version that does not exist → `404 not_found`; a `version` that is not a number from 1 up → `invalid_request`.
- `POST /api/s/participants` — `{ displayName }` → `201 { participantId, participantToken, displayName }`, with the name as stored (one visible line); a name with nothing visible → `invalid_request`. With a session, the participant is the account's: the answer has no `participantToken`, and is `200` with the existing participant when the account already has one here. The author does not see a participant before their first send.
- `POST /api/s/participants/claim` (session; optional participant token) → `{ participant: { participantId, displayName } | null }`: who the account is on this share, after it took over the guest the token names ([One account, one participant per share](#one-account-one-participant-per-share)).
- `PATCH /api/s/participants/me` — `{ displayName }` → `{ participantId, displayName }`. The author sees the new name at once if they have the reviewer, and with the first send otherwise.
- `GET /api/s/comments?after=<commentId>&limit=<1..500>` → `{ participant: { participantId, displayName } | null, comments: ShareGuestComment[], unsentDeletions, next: string | null }`, this participant's non-deleted comments, oldest first, with the name the server has for them. `participant` is `null` for a session whose account has no participant on this share. `ShareGuestComment = { commentId, clientId, version, kind, page, rect, rects, quote, body, createdAt, updatedAt, sentAt, pending, placements: [{ version, page, rect, rects }] }`. `sentAt` is when the author's copy last changed, `null` for a comment that was never sent; `pending` says the author does not have the comment as it is now; `placements` are in the order of their versions. `unsentDeletions` counts the comments the author has that the reviewer deleted since: they are not listed any more, and the next send delivers their deletion.
- `PUT /api/s/comments/:clientId` — `{ kind, page, rect, rects, quote, body, version }`, `clientId` a UUID the viewer chose. No case records anything for the author.
  - No comment with that `clientId`: creates it on `version` → `201` with the comment. `version` must be a version of the share, the latest or an earlier one, and `page` must be on it (`< pageCount`); otherwise, and on a share without a PDF yet, `invalid_request`.
  - The comment exists: replaces its `body` → `200` with the comment. The mark (`kind`, `page`, `rect`, `rects`, `quote`) and its `version` are immutable and the request's values for them are ignored; move a mark by deleting and recreating. A request whose `body` equals the stored one changes nothing, so a retry is safe.
  - The comment is deleted and the author still has it (it was sent, and no send has delivered the deletion): takes the deletion back → `200` with the comment. It is the same comment, with its `commentId`, mark, `version`, `quote` and `placements`, and with the request's `body`, which is checked like an edit's; a refused request leaves it deleted. With the text the author has, the comment is not `pending` and a send has nothing to deliver for it, so the author sees no change; with another text it is one pending edit. `unsentDeletions` no longer counts it.
  - Any other deleted comment, one the author never had or one whose deletion was sent → `409 deleted`.
- `DELETE /api/s/comments/:clientId` → `204`, also for a comment already deleted; an unknown `clientId` → `404 not_found`. A comment the author never had loses its text at once, never reaches the author and stays deleted. One the author has stays with the author as it was sent until the next send, which delivers the deletion with an empty `body` and `quote`. Until that send a `PUT` takes the deletion back; after it the deletion is final.
- `POST /api/s/send` (participant token or session; no body) → `{ sentAt, changes }`: delivers every pending comment of the participant to the author in one transaction, and the participant with them on their first send. `changes` is the number of comments delivered and `sentAt` the time they all carry. With nothing pending → `{ sentAt: null, changes: 0 }` and nothing is recorded, so sending again is safe. It counts as a write for rate limiting.

A comment has one writer, the holder of its participant token or the account it belongs to, so the server applies writes in arrival order and needs no revisions: the last save wins.

### Share Worker account API: `<shareOrigin>/api/account…`

No link token. These routes exist for [signing in](#signing-in). Making a session is rate limited per IP like guest writes. `GET /api/account` is a read and is not, and neither is deleting a session: a refused sign-out would leave the session alive after the viewer forgot it.

- `GET /api/account` (optional `X-Account-Session`) → `{ signIn: { authorizeUrl, clientId, scope } | null, account: { name, email } | null }`. An unknown or expired session is not an error here: `account` is `null`.
- `POST /api/account/session` — `{ code, verifier }` as `Content-Type: application/json` → `201 { sessionToken, account: { name, email } }`. Any other content type → `400 invalid_request` before the request is counted or the provider asked: this is the one write that needs no custom header, so another site's page could otherwise post to it without a preflight and spend the reader's write allowance. A code the provider refuses, a provider that does not answer, or an identity without a subject → `400 sign_in_failed`. No sign-in configured → `404 not_found`.
- `DELETE /api/account/session` (`X-Account-Session`) → `204`, also for a session that is already gone.

Every Share Worker response carries `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`, and no CORS headers (the guest API is same-origin; the author API is called server to server). The Worker runs before static assets (`run_worker_first`), so the viewer's HTML and assets get the same headers and nothing under `/api/` is answered with a file.

## Reviewer viewer (track C)

- Static build served by the Share Worker at `/`. It is one page, since the link token is in the fragment, so any other path is a file of the build or `404`. CSP on HTML: `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`. Inline styles are allowed because `PdfView` and React set them; scripts stay strict. No analytics, third-party requests or remote images.
- PDF input: `PdfView` opens a PDF from bytes (`data`), so the viewer fetches it with headers; its PDF.js configuration (cmaps, standard fonts, worker) works under the CSP above from same-origin assets, including embedded fonts, CJK text and scanned PDFs. The build carries Papilot's licence and the third-party notices at `/licenses.txt`.
- Translations: the workspace bundles every language; the viewer build replaces that module (`src/web/share/locales.ts`) and loads only the reader's language, before it renders.
- Reads the link token from `location.hash`, keeps the fragment in the address bar so reload works, and sends it only in headers. A link without a token shows a screen where the reviewer can paste the full link (parsed locally).
- Reuses the workspace's marking model (text, point, region, delete/replace), PDF toolbar, note card and notes panel, so rects and kinds match `Annotation` and the reviewer sees what the author sees. The toolbar is the page's only bar: the title leads it. The reviewer's comments are listed on the workspace's note card (`PdfNoteCard`, inline) with a save button in place of the task button, docked beside the paper, or in a modal `<dialog>` at 900px and below: a card at the paper's edge, and a sheet at the foot of a phone's screen. Each comment is a card of its own, as a task's notes are in the workspace: a hairline around a raised surface, with its edit and delete tools dimmed until the card is pointed at or holds focus (never hidden, and at full strength on touch screens). The comment open on the paper and the one being rewritten carry an accent border and ring, which change no size. The note open on the paper has its two tools beside its text, and a long one scrolls inside its card. An empty panel says how to comment in one line under the notes icon. A deletion is taken back from a card docked at the panel's foot, and the notices above the paper (a failed sign-in, a comment not saved yet) are amber bars. Comment composer, own-comment list, edit text and delete work with mouse and touch.

**The server is the only store of comments.** The viewer keeps no comment queue or copy in browser storage.

- **Saving.** Creating a comment is one `PUT` with a new `clientId`; editing is a `PUT` to the same `clientId`; deleting is a `DELETE`. While a request is in flight its composer or card shows it as saving. An edit is saved by its save button, Enter (a new line on touch screens), Escape, a click elsewhere, or the panel closing, as in the workspace. In the comments panel a click elsewhere saves once the press has ended, and the saving state is part of the card's title row, so no control moves between press and click. When a save fails, the text stays in its editor with the reason, where it can be discarded, and the reviewer saves again, which repeats the same request: a create that did land is answered with the comment. Each comment sends one request at a time: while one is in flight the comment's editor is read-only and its buttons are disabled. A request with no answer after 30 seconds counts as failed (the PDF download has no such limit). The viewer offers Undo after a deletion. A comment the author has is saved again under its own `clientId`: while its deletion is not sent, the service takes the deletion back, and the comment returns as itself, where it was listed, with its placements, so deleting and undoing leaves a send nothing to deliver for it (unless its text differs from what was sent, as before the deletion). Any other deleted comment stays deleted on the service: one the author never had, on which no request is spent, and one whose deletion was sent meanwhile, here or in another tab, which answers `deleted`. Undo writes those again as a new comment, with the mark and the version they were made with. Either way the edit that was open in the comment is reopened. The offer stands until it is taken or another comment is deleted, as in the workspace.
- **Versions.** The share lists its versions (`GET /api/s/share`), and the viewer fetches one PDF at a time (`GET /api/s/pdf?version=n`).
  - The paper opens on the latest version, and shows "PDF not ready yet" while the share has none. A comment that comes back from a trip to sign in opens on the version it was made on.
  - With two or more versions the toolbar has a version menu after the title; with one, nothing is added. The menu is a native `<select>` (the system's picker on a phone) under a label that reads "Version n", or "vn" at 680px and below. It lists every version: the options read "Version n (latest) · date" and "Version n · date", newest first, with the time added when two versions were shared on one day.
  - Choosing a version first saves the note open on the PDF, then downloads the file while the version on screen stays (the menu names the new one beside a spinner, with `aria-busy`), and swaps once no note is being written. Focus stays on the menu. A download that fails says why above the paper and leaves the page as it was.
  - The share is read again whenever the comment list is. A version shared since is announced by a notice (`role="status"`) above the paper, or inside the drawer when that covers the page: "The author shared version n." with **Open version n** and a close button. The page never changes version by itself. The menu has the new version at once; the notice waits while a note is being written on the PDF, because a bar above the paper resizes it, and the PDF view then lays its pages out again and takes the keyboard from the note. A closed notice stays closed for that version. After **Open version n** the keyboard is on the version menu; after the close button too, or on the drawer's heading when the notice was in the drawer.
  - A new comment is saved with the version of the pages it was marked on (`pdfKey` of `PdfView`), which are the old pages while another version is on its way. The service takes a comment on any version, whichever is the latest.
  - On the version shown, a comment made on it is at its mark; one made on another version with a placement for this one is at the placement, and its card reads "From version n · Page p"; any other is listed under "On other versions" as "Version n · Page p", with no mark on the page. The version leads these lines because a narrow card cuts them short at the end. The number on a card under "On other versions" opens the version the comment was made on, with its note open. Edit and delete are the same requests in all three places: an edit sends the comment's own mark and version.
  - Comments are numbered in the order they are listed: those on the page first, from 1, so the marks on a page and a new note's number agree with the PDF view; then those on other versions. A comment's number can therefore differ from one version to the next.
  - A comment that Undo had to write again as a new one (see Saving) is on its own version and has no placements: when it was a carried one, it is listed under "On other versions" until the author's Papilot places it again.
- **Sending.** Saving stores a comment with the service; the author has it only after **Send** (`POST /api/s/send`).
  - A comment the author does not have as it is now says so in its card's title row, after an amber dot: "Not sent" for one the author never had (`sentAt` is null), "Edited, not sent" for one it has in an earlier state. A comment the author has says nothing.
  - The panel has one foot. While something is pending it holds the count of what a send would deliver ("n comments not sent", or "n changes not sent" when deletions the author has not received are among them: `unsentDeletions`), "This link works until date." (with the time in the last two days), and **Send**, the panel's primary action. Otherwise it holds the sign-in hint, or the brand line. After a send it says "Sent to the author." until something is pending again, above the sign-in hint when that is due.
  - **Send** first saves what is still being written (the note open on the PDF and edits open in the panel) and waits for requests in flight, so the author gets what is on screen. If one of those saves fails, nothing is sent and the foot says "One of your comments is not saved." The request then delivers everything, and the viewer marks what it had listed as sent and reads the list again, which shows the state the service has. A send that fails says why in the foot (`role="alert"`), changes nothing and can be repeated. While it runs the button reads "Sending…", stays focusable (`aria-disabled`) and sends nothing more; a save or deletion begun meanwhile waits for the answer, so it is not counted among what was sent. When the button goes, the keyboard is on the line that says the comments were sent.
  - Leaving the page (`beforeunload`), and another link opened in the same tab (`confirm()`), also ask while a send is in flight or while this visit wrote, changed or deleted something that is not sent. A visit that only read asks nothing, whatever an earlier one left unsent.
  - When the link ends while the page is open, its screen lists the pending comments the page had loaded in one read-only field, beside the unsaved text: per comment the version (when the paper has more than one), the page, the quote and the text. They can be copied and no longer sent.
  - Signing in, signing out and the guest hand-over send nothing: pending comments stay pending, as the account's. Leaving to sign in does not ask about them, since they are saved.
- **Unsaved text.** Text in an editor is the only copy until it is saved, so nothing replaces it without the reviewer's say:
  - Leaving the page with unsaved text, a comment that waits for a name or in its banner (also one without text, such as a strike-through), or a save in flight asks for confirmation (`beforeunload`). iOS Safari shows no such prompt, so there a tab that is closed or discarded loses the text of an open editor.
  - Another share link opened in the same tab (pasted into the address bar, or reached with Back) asks first with `confirm()`; declining restores the link and keeps the paper.
  - A share that ends or expires while text is unsaved shows its usual screen with that text in read-only fields, to be copied. Comments that were saved and not sent are listed there too (see Sending).
  - A save or deletion that fails while the panel is closed is announced above the paper, with a button that shows its card.
  - Selecting another comment first saves the note open on the PDF. If that save fails, the note stays open with its text and the reason, and the selection does not move.
- **Identity.** Without an account, one browser is one reviewer per share: `{ participantId, participantToken, displayName }` under `papilot-share:<shareId>`. The viewer asks for a display name the first time the reviewer comments (prefilled from `papilot-share:name`), with one line saying comments can be edited later from this browser. Where Web Locks are available, joining runs under the lock `papilot-share:join:<shareId>` and reads storage again first, so two tabs that join at the same moment become one reviewer. A tab that had to wait for the lock can get it before the other tab's write to storage reaches it, so it looks for that write for up to a second before it joins itself. Without Web Locks, each tab may create its own, and the author sees that name twice. Other tabs take over the reviewer from the `storage` event. When storage cannot be written, the reviewer is kept for the life of the tab and the name dialog says the comments cannot be edited after the tab closes.
- **Signed in.** With a session in `papilot-share:account`, the reviewer is the account's participant, and nothing about them is stored per share. Opening a paper on which the browser holds a guest sends `claim` first, with that guest's token, and then forgets the token: the guest's comments are the account's from then on. Without a guest, the comment list says who the account is here. If `claim` gets no answer or is refused, the browser stays the guest it was for that paper and claims the next time. A `claim` that did reach the service ended the guest's token, so a guest request then answers `not_found` on a live link; with an account signed in, the viewer claims again at that point, once per load of the list, which answers with the account's participant. A save or a deletion refused that way reads the list again, so the next try is the account's, and the deletion is reported as failed, because the comment is still there. A `claim` refused with `quota_exceeded` leaves the browser a guest on that paper while the dialog names the account; no notice says so yet. The first comment needs no name dialog: the participant is created with the account's name, which the reviewer can change like any other. A session the service no longer knows (`signed_out`) is forgotten, with a notice that says to sign in again to edit the comments; what is on screen stays, and a save that was refused keeps its text and says to copy it before signing in again, because signing in leaves the page. An account another tab has stored since is left in place. Signing in or out in one tab reaches the others through the `storage` event: a tab that was signed out elsewhere keeps showing its comments until it is reloaded. **Sign out** in a tab clears that tab's comments from the screen, after asking if text is unsaved; the comments stay with the paper.
- **Offering sign-in.** Only where the service offers it (`signIn`), and never in the way of commenting:
  - the name dialog of the first comment is two groups with a hairline between them. The first is the name: the dialog's title is the field's label, one line says what the name is kept for, and **Continue** has the group's width under the field. The second is the account: a line on what an account adds, which says an account can be created there (the provider's page offers both), over **Sign in**, also with the group's width, so the sentence has the dialog's width and not what a button leaves of it. Each group has one action, so the dialog has no row of buttons at its foot and is closed by its close button, Esc or a click outside;
  - once a guest has a comment and nothing waits to be sent, the comments panel's foot says once that the comments can be edited in this browser only, with a sign-in button that opens the account alone (not the rename form, where Enter would rename). The hint takes the place of the "Shared with Papilot" line, so the panel has one foot, and the line returns when the hint is closed or the reviewer signs in; closing the hint is remembered (`papilot-share:sign-in-hint`);
  - the reviewer's name in the comments panel opens the same dialog to rename them: the name field with **Save name** beside it, and under a hairline the **Account** group, which signs in, or says who is signed in with **Sign out** beside it;
  - before anyone comments in this browser, a **Sign in** button stands in the name's place, which is how a reviewer who signed in on another device finds their comments.
- **Leaving to sign in.** Signing in reloads the page, so what is unsaved is dealt with first. A first comment waiting for a name is kept with the sign-in state (`papilot-share:sign-in`, `sessionStorage`) under the `clientId` it will be saved with, and is saved and opened on the paper as soon as the reviewer is back and signed in. If they come back without having signed in, the name dialog opens again for that comment; closing it leaves the comment in a banner above the paper, to be saved under a name or discarded, and it counts as unsaved text until then. If the paper fails to load on the way back, the comment waits for **Try again** and is saved then. A comment that stays on the page after all is taken out of the stored state by what becomes of it there: it is saved, it is discarded, or its composer is closed. A later reload then cannot save its old text over an edit made since. Closing the name dialog alone does not take it out: the page may be on its way to the provider, and nothing tells a page that its navigation was stopped, so until one of those happens a reload brings the comment back as it was when sign-in began. One comment travels. Anything else that is unsaved would be lost (text in an editor, or another comment waiting for a name or in its banner), so signing in asks first (`confirm()`). The paper opens at its start after the return.
- **Coming back.** The answer in the address is read once per page load, together with the stored state. A code is exchanged only with that state and the `state` value it left with; an answer without them (a link made to sign the reader in as someone else) is dropped from the address unread, and a stored state for another paper than the one in the address is dropped too. An answer ends the stored state, whatever it says: its secrets go and the paper's link stays, so that an answer the provider sends again (Back to its page after signing in, which sends the browser on) shows the paper rather than a page without a link, and exchanges nothing. The comment stays beside the link until it is saved or discarded, so a reload before then (the paper failed to load on the way back, and a browser may reload a page nobody has touched yet without asking) brings it back to be saved. Coming back without an answer keeps the stored state whole, because the provider's page is one Forward away in that tab and its answer may still come; the comment goes with it again, unless it was saved or discarded, or its composer was closed, meanwhile. An answer that does not match, or the provider's refusal, shows a notice that sign-in did not complete; turning back at the provider's page shows nothing. The provider's address is parsed and must be HTTPS (or this machine, in development). A navigation that never leaves the page offers sign-in again after eight seconds, and a page the browser restores from its back/forward cache keeps its comment where it is. Where the service could not be asked whether it offers sign-in when the page loaded, it is asked again when the tab is shown, focused or back online.
- **Staying current.** The comment list loads when the paper opens, after joining, when the tab becomes visible or regains focus, and when the browser comes back online. Its answer carries the reviewer's name, so a rename made in another tab shows. When the tab is shown or focused again, or back online, the share is read again too, with the link alone: that is how a new version is found, and how a reader without comments sees that the link has ended. Any other failure of that request is ignored.
- **Other tabs.** A comment changed in another tab shows after the next load. Saving over it wins, as the last save. Saving to a comment another tab deleted brings it back with the saved text while the author has the comment and not its deletion: the service takes the deletion back, and the save is an ordinary one. Otherwise it is answered `deleted`: the comment stays deleted, and the viewer writes the text as a new comment at the same place, with a notice that says so. The new `clientId` is derived from the deleted one (`nextClientId`), here and when a deletion is undone, so trying again after a lost answer names the same comment. The two uses derive different ids, so an edit and an Undo from two tabs keep both texts.
- **`not_found`.** After a `404` on a request that carried the participant token, the viewer asks `GET /api/s/share` once with the link alone. A link that no longer works shows its screen (not found, revoked or expired). With a working link, a `DELETE` means the comment is already gone; any other request shows its ordinary failure with a retry.
- Text longer than the limit is refused with a message and kept in the editor; generated quotes are shortened by code point. A card shows a state only while a save is pending or failed, or while the author does not have the comment (no resting "Saved" or "Sent" badge).
- States: loading, missing token, invalid link, not ready yet, revoked, expired, comments failed to load (with retry), empty, a version on its way, a send in flight or failed. Opening another link resets the viewer and ignores late answers for the previous one. Light/dark, desktop/mobile, iOS Safari. Strings go through `t()`; the viewer follows the browser language.
- A small "Shared with Papilot" link to `https://papilot.ai` is the only branding.

## Author side (track B)

### Note attribution

`Author` has `kind?: 'owner' | 'guest' | 'pdf-import'` and an optional `color`; note cards and PDF marks show initials avatars (deterministic color from the author id, never a remote image URL); the notes list can filter by author. A note imported from a share carries `share: { shareId, commentId, participantId }` and `author: { id: 'share:<shareId>:<participantId>', name, kind: 'guest' }`. A signed-in reviewer's notes also carry `author.email`, the verified address of their account. The note card marks such a reviewer with an icon after the name, labelled "Signed in as …" (the chip's tooltip shows it); the share dialog lists the address in full beside the reviewer, behind the same icon. The icon is what tells a verified address from a guest who typed `Ada <ada@example.org>` as a name. The address follows the account on every note, also one already sent to a task, which keeps the name it was sent with; it is shown to the author and is not written into agent prompts. (A reviewer whose account has no name is named by the part of the address before `@`, and that name is in prompts like any other.)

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
share_links          (share_id pk, project_id, document, title, link_url, author_key, share_origin, account_user_id,
                      status, expires_at, created_at,
                      cursor integer default 0, last_synced_at, last_error, ended_at, final_synced_at, view)
share_link_versions  (share_id, version, build_key, build, sha256, byte_size, page_count, uploaded_at, upload_error,
                      primary key (share_id, version))
share_link_notes     (share_id, comment_id, annotation_id, seq, body,
                      version, kind, page, rect, rects, quote, deleted, placed_version integer default 0,
                      primary key (share_id, comment_id))
```

`author_key` and `link_url` are secrets: never logged, sent only to the author's own local workspace UI, and removed with the share.

A share has a `share_link_versions` row for each version, the first from the moment the share is stored. `build` records where that version's build is (`pdf`, `root`, `cwd`, `sourceDir`, and its folder in the build cache), so places on it can be located after a restart. Only the last version can be waiting for its upload (`uploaded_at` null, with why it last failed in `upload_error`). Until that upload has finished, the share's latest version is the last one uploaded: for the dialog, for reviewers and for placements.

`share_link_notes` keeps for each comment the note it became, the change last applied (`seq`) and the reviewer's text last put on the note (`body`); the version it was made on with its mark there (`kind`, `page`, `rect`, `rects`) and the text that version's PDF has under the mark (`quote`), all set once; whether the reviewer took it back (`deleted`); and the latest version it was placed for (`placed_version`).

### Keeping the shared builds

Importing a comment needs what `locate()` and re-anchoring read for the build of its version: its PDF, SyncTeX and compiled input tree. Placing a comment on a later version needs the PDFs of both. They stay in the paper's build cache. The cache already keeps builds that notes are on; a share adds the folder of each version's build to the cache's `pinned-share.json` (the engine's pin files, which both the manuscript's and the review engine's cleanup honor) when the version is stored, and removes them all once the share is purged locally. Imported notes then keep their builds like any other note. If a build is gone all the same (the cache was deleted by hand), comments on that version still arrive as notes on their page, without source lines, and are not placed on later versions.

When the paper's folder is moved in Papilot, its build cache moves with it: the recorded build paths of every version and the pin list are rewritten for the new place, so the shared PDFs stay, and comments keep arriving on them and being placed. The SyncTeX data of those builds still names the old folder, so comments that arrive after the move have no source lines; notes imported before it keep theirs. A paper pointed at another copy of its folder (a fresh clone, with the first folder left in place) keeps its shares' builds where they are.

### Creating a link

`POST /api/projects/:id/shares` requires `{ document, buildKey }` naming the PDF the author sees and refuses a build that is not ready, with one message each for a failed compile, a compile still running and a PDF that changed meanwhile. The server reads that build's PDF and computes its sha256, size and page count before it asks Relay for the share, so a recompile meanwhile cannot change what is shared. It stores the share row and its version 1, with those values and the build's place, in one transaction, records the build's folder in `pinned-share.json`, then uploads the PDF as version 1 (`PUT …/versions/1/pdf`) and records `uploaded_at`. When storing the share fails after Relay answered with one this computer can address (an id, a key and an accepted origin), the server stops the new share on the service (best effort), so no link stays open that this computer does not know. A failed or interrupted upload keeps its reason in `upload_error`; the upload runs again at startup and from **Retry upload**, from the same cached PDF, checked against the stored hash. The link is not offered for copying before the upload has finished.

### Updating a link

`POST /api/projects/:id/shares/:shareId/versions` with `{ document, buildKey }` uploads the PDF the author sees as the link's next version, with the build checks and messages of creating a link. It is refused, each with its own message, when the share has ended, when `document` is not the share's, when the PDF is the latest version's (the same sha256), and while the last version's upload has not finished: a version is the latest plus one, so that upload is retried instead.

The version's row is stored with the PDF's hash, size, pages and build before the upload, and its build's folder is pinned. The request answers with the share once the upload has ended, either way. A failed upload keeps its reason on the version and runs again at startup and from **Retry upload**, as for the first version; the share's other versions are untouched, and reviewers keep opening the last one uploaded. An upload whose answer was lost is found by the next pull, which marks a version as uploaded when the service lists it with the same hash. A version refused because the account's stored PDFs are at their limit (`quota_exceeded`) says so and tells the author to stop sharing links they no longer need. A version whose build is gone before its upload finished cannot be uploaded, and blocks later ones: the author creates a new link.

### Ending and removing

Removing a paper stops its active links (best effort, whether or not the pin list can be written) and forgets their secrets; startup does the same for shares whose paper is gone. **Stop sharing** on a share the service no longer knows (`not_found`) ends it locally too. A pull that fails does not end a share, so a fault of the service cannot end the author's links. A share is forgotten locally once the service has purged it (30 days after it ended).

### Pull and import

Sync is serialized per share. The feed carries each comment as its reviewer last sent it: its text, its version and mark, `sentAt`, and `deleted` for a deletion they sent. Nothing a reviewer has not sent reaches this computer. Each page of `changes`:

1. Outside any transaction, for each new comment that is not deleted: validate page and rects against the PDF of the version it was made on (`version`), then `manuscripts.locate(project, that version's build key, page, rect, rects, …)` for the verified quote and source lines (the guest's quote is never used). A failed locate still allows a note without source, as PDF import does. A comment on a page its version does not have, with a malformed mark, or on a version this computer has no row for becomes no note.
2. In one synchronous `store.transaction()`, re-read the live annotation rows and apply each change whose `seq` is newer than the one recorded for its comment:
   - **New comment** → `saveAnnotation` with `key` = the build key of its version, `document`, the guest author, `share` and `createdAt = sentAt`; its version, mark and located quote are recorded with it. The workspace shows the note on newer builds like any note. A comment first seen already deleted creates nothing.
   - **Edited comment** → one rule decides, from the note as it is now:
     - the author deleted the note → nothing changes, also when the author later undoes that deletion: the note comes back with the text it had, and the reviewer's edit or deletion made meanwhile is not applied to it;
     - the note still has the reviewer's last text and was not sent to a task or resolved → its comment is updated in place, keeping re-anchored key, geometry and group;
     - otherwise (the author changed its text, sent it or resolved it) → the new text arrives as a new note at the same place, dated by its `sentAt`, and later edits follow that note.
   - **Deleted comment** → the note is deleted under the same "still the reviewer's text, not sent, not resolved" condition; otherwise it stays.
   - **Participant change** (a rename, or an account taking or leaving the participant) → update `author.name` and `author.email` on that reviewer's notes that were not sent.
   - **Comment moved to another participant** (the reviewer signed in on a device that had commented as a guest) → the note's `author` and `share.participantId` follow, unless it was sent; its text is handled by the rules above.
   - Advance `cursor` to the page's `cursor`.

Replaying a page is idempotent. A pull reads the share's status before draining changes, and only a pull that saw the share ended counts as the last one, so a comment accepted just before the end is still brought in. A pull that fails after some pages reports the changes it did bring in. Sync runs on paper open, window focus, every 60 s while the paper is visible and a share can still be pulled, on demand, and once more after the share ends.

### Placing comments on the latest version

After a version's upload has finished, and after each pull of an active share, comments made on earlier versions are placed on the latest uploaded one. Import comes first. Placing reads whole PDFs, so it runs apart from uploads and pulls, one run per share: neither waits for it, and nothing that fails in it fails them or holds up a later import.

- A run takes every comment that the reviewer has not deleted, that was made on a version before the latest, and that is not yet recorded as placed for it (`placed_version`). What the author did with its note (deleted, edited, sent, resolved) does not matter: a placement is for the reviewer's view of their own comment.
- Each is looked for in the latest version's PDF from its mark on the PDF of its own version and the text under it, by the rule that shows a note on a newer build (`PdfReader.place`).
- Places found go to the service in requests of at most 100 (`PUT …/versions/:n/placements`). Each comment is then recorded as placed for that version, found or not, and not looked for again until the link has a newer one.
- A request that fails leaves its comments unrecorded, and the run after the next pull tries them again.
- A comment whose own build or the latest version's build is no longer in the cache, or whose mark was not one its version can have, is recorded as tried.

### Local routes

All share routes are local-only: they are rejected before the remote-environment proxy forwards anything when a remote environment is selected (including encoded-path variants), and through Connect tunnels, like the Connect account routes. The manuscript response carries `shareSync` only for this computer's own workspace, and the workspace offers **Share for review** only when it is there, so a visitor through a tunnel or another environment is not shown an action that would be refused. Account calls reuse settings-sync's credential handling (`clerkToken`, `includeOAuth`, `expectedUserId`).

- `GET /api/projects/:id/shares` → the paper's shares with status, link, reviewers, counts, last sync and errors. Each says which version it shares (`version`, `buildKey`: the latest uploaded), whether the PDF the paper shows is that version (`current`), and, for a version whose upload has not finished, its number, whether the upload is running and why it last failed (`pendingVersion`, `uploading`, `uploadError`). Reviewers and counts are the service's: those who have sent, and their sent comments.
- `POST /api/projects/:id/shares` — `{ document, buildKey, title, expiresInDays, authorName?, clerkToken?, includeOAuth?, expectedUserId? }`.
- `POST /api/projects/:id/shares/sync` — pulls every share of the paper that still pulls.
- `POST /api/projects/:id/shares/:shareId/versions` — `{ document, buildKey }`: the PDF shown becomes the link's next version.
- `POST /api/projects/:id/shares/:shareId/upload` — retries the unfinished upload of the link's last version.
- `POST /api/projects/:id/shares/:shareId/revoke`.

The Share Worker origin comes from Relay's create response and is stored per share. For tests and the dev server only, `PAPILOT_SHARE_DEV_URL` (must be a loopback `http://` origin; honored only when Papilot runs from a Git checkout, so an installed copy ignores it) makes the local server create shares there with a fixed development bearer instead of Connect credentials, so production Clerk tokens never reach it.

### Workspace UI

A **Share for review** action next to the PDF export and annotation import actions opens a dialog for the selected document (links for other documents of the paper are listed separately): sign in to Connect in place if needed; create the link (title, expiry as three radio buttons in one row, 7, 30 or 90 days, and a line naming the account reviewers will see it shared by); then each active link: its title over its version (once it has more than one), the date it works until and the date it was shared, the link with **Copy** and **Open** (an ordinary link in a new tab, `rel="noopener noreferrer"`, which the desktop app hands to the system browser), the reviewers who have sent, each with the initials avatar their notes carry on the paper and the count of their sent comments, last sync with **Check now**, and **Stop sharing**. Nothing says when a reviewer was last active.

When the PDF shown is not the one a link shares, the link says so and offers **Update shared PDF**, with what that does beside it: the link stays the same, reviewers keep their comments, and anyone with the link can still open earlier versions until the link ends. While the paper compiles or did not compile, the button is disabled and the link says which. While the upload runs the button is disabled; when it failed, the same button is **Retry upload**, and the link says which version reviewers still see and why the upload failed, the storage limit included. When no active link shares the PDF shown, a plain **New link for this PDF** after the links opens the form for a link of its own. The list is read again when the PDF behind the open dialog changes.

After an action, focus returns to the control that started it; when that control is gone (a stopped link, a closed form or confirmation), focus goes to the control that opened it or to the dialog's heading. Esc in the stop confirmation closes only the confirmation, also while another link is being checked. Reviewer notes appear in the normal notes list and on the PDF with their author's avatar; the author filter narrows to one reviewer.

## Development, CI and tests

- The share service is a Web `Request → Response` handler with injected database (with real transactions), object store and rate limiter. The Worker binds Hyperdrive, R2 and rate-limit bindings; `infra/relay/scripts/share-dev.ts` binds persistent PGlite (migrations applied, real transactions), a filesystem object store and an in-memory limiter, listens on loopback only, refuses `NODE_ENV=production`, serves `dist-share/`, and adds an unauthenticated development `POST /v1/client/shares` that accepts only the fixed development bearer. It also plays the identity provider (`/dev/idp/oauth/authorize`, `/token`, `/userinfo`): a page where the developer types a name and an email address, authorization codes checked against their PKCE challenge, and the same exchange code as the Worker, so signing in works in a checkout without Clerk.
- Relay tests (Vitest + PGlite): auth matrix, scoping, seq window/cursor (including participant renames between comments), comment create/replace/delete and tombstone rules, quotas, upload retry/finalize races, cleanup, account deletion, contract fixtures, and reviewer sign-in: the code exchange against a fake provider, sessions and their expiry, one participant per account, taking over and merging a guest, and deleting an account that reviewed. Behavior that depends on Postgres concurrency is also exercised against real Postgres where CI provides it, or reported as not covered.
- Root tests: `node --import tsx --test tests/share-*.test.ts` against a fake share server, and `tests/share-e2e.test.ts` against the real dev handler (CI's **Share links end to end** job sets `PAPILOT_REQUIRE_SHARE_E2E=1`, so missing LaTeX or relay dependencies fail it instead of skipping): create, upload and crash-resume, updating a link (what is refused, a failed upload retried, a lost answer, storage), the builds of every version surviving cache cleanup, a restart and a moved folder and let go when the share is purged, sync/import idempotency of what reviewers sent, comments on earlier versions and their placements on real PDFs (found where the passage moved, none where it is gone, not looked for again once recorded, tried again after a failed request, more than a hundred in several requests, none for deleted comments or comments on the latest version), edit/delete/rename rules, prompt provenance fixtures, route guards (remote proxy, tunnel, encoded paths).
- Browser: `scripts/check-share-viewer.mjs` (`npm run test:share`) drives the built viewer with Playwright against an in-memory mock of the guest API that follows this document. It covers comment, edit, delete, reload persistence, a failed save kept in its editor and saved again, a create retried after its answer was lost, the leave-page prompt, a failed save in a note's popover staying on that note, keyboard focus through a save and a delete, undoing a deletion (also of a comment being edited, and in a long list), a press on another card while an edit is open, saves as the panel closes, another link asking before it replaces unsaved text, a share that expires showing the unsaved text, a reader in another language loading only that language, two tabs (one reviewer after joining at once, a rename and a new comment showing in the other tab on focus, a comment deleted in the other tab), storage that cannot be written, revoked/expired/missing token/not ready, mobile, dark and no CSP violations; the workspace dialog has its own check (`scripts/check-share-dialog.mjs`, part of `npm run test:ui`), with a real LaTeX build and the fake share server: creating a link, reviewers who show once they have sent, updating the link (uploading, a failed upload retried from the same button, storage full, a paper that does not compile, a PDF that changes behind the open dialog), a link of its own, a sync error and stopping, with where focus goes, at desktop and phone sizes in both themes. `scripts/check-share-accounts.mjs` drives sign-in against the same mock and a stand-in provider (both in `scripts/share-viewer-fixture.mjs`): the first comment saved on the way back from signing in, a second device, a guest's comments handed to the account and another guest's merged into it, signing out here and in another tab, a session the service ended, the one-time hint, a refusal, turning back and a stopped navigation with the waiting comment kept (also when its dialog is closed on the way out, until it is saved or its composer is closed), sign-in asking before it drops a comment waiting in its banner, two comments with one of them on the way to sign in, a strike-through that waits like any other comment, a reload after the paper failed to load on the way back, a hand-over whose answer was lost and one that does not get through (asked once more per load, a deletion not shown as done, a refused save that hands over), a refusal meant for an older session leaving a newer one in place, where focus goes when the banner or its dialog closes, a code the tab did not ask for, a service without accounts, and a phone in both themes. The provider is a stand-in, a page restored from the back/forward cache is a `pageshow` event sent by hand, and both scripts run in Chromium only. Screenshots are inspected. Race checks hold requests at explicit gates rather than relying on elapsed time.
- End to end: `tests/share-e2e.test.ts` runs the dev share server and a local Papilot with a disposable LaTeX paper. A reviewer comments through the guest API and the author's sync imports notes on the right page with source lines; edits and deletes propagate; everything still resolves after a restart. A reviewer who signs in through the development provider keeps their comments under the account, a second device's guest comments join them, and the author's notes and reviewer list carry the verified address. A second test opens the link in the built viewer in a browser: a note on selected text, an edit, a sticky note, a reload, signing in from the reviewer's name, a deletion and a stopped share, each checked in the author's notes.
- CI: `relay-ci` also runs when `src/share-contract.ts`, `tests/fixtures/share-contract/**` or `src/web/share/**` change; the relay deploy workflow builds `dist-share/` before planning and deploying.

## Not in this change

Stopping comments while the PDF stays readable; replacing a link; removing an earlier version from a link, or freeing its storage, without ending the link; showing two versions side by side; placing a comment on versions other than the latest; listing and stopping an account's shares from another computer; restricted links that require reviewers to sign in, or to sign in with specific accounts; a signed-in reviewer's list of the papers they reviewed; email to a signed-in reviewer when the author responds; carrying open edits and the reading position through sign-in; reviewers seeing each other's comments; author replies and "addressed" status visible to reviewers; email notification on new comments; live push instead of polling; a reviewer-side queue that sends comments written offline; end-to-end encryption of the PDF and comments.
