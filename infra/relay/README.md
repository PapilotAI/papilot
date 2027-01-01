# Papilot Connect Relay

Self-contained Cloudflare Workers relay service for **Papilot Connect** (remote computer access over Cloudflare Tunnels, DPoP session minting, account management, and Settings & Activity Sync), deployed via Alchemy.

## Architecture

- **Control plane, not a data proxy**: links Papilot computers to Clerk accounts, allocates Cloudflare Tunnel hostnames under `RELAY_TUNNEL_ZONE_NAME` (`relay-<12-char digest>.papilot.app` in production, `<stage>-<16-char digest>.papilot.app` in non-prod stages), and mints one-time DPoP-bound bootstrap credentials.
- **Storage**: PlanetScale Postgres accessed through Cloudflare Hyperdrive (single `PS_5` cluster with logical database isolation for `relay-staging`), plus Durable Objects and Queues for background cleanup and delivery.
- **Identity & Observability**: Clerk JWT / OAuth verification (`papilot-relay` audience) and Axiom traces/monitors.
- **Key files**:
  - [`alchemy.run.ts`](./alchemy.run.ts) — Alchemy stack (`"T3CodeRelay"`)
  - [`src/http/Api.ts`](./src/http/Api.ts) — Relay HTTP API
  - [`src/deploymentConfig.ts`](./src/deploymentConfig.ts) — stage domain and tunnel hostname derivation
  - [`packages/contracts/src/relay.ts`](./packages/contracts/src/relay.ts) — wire contracts
  - [`scripts/relay-deploy.ts`](./scripts/relay-deploy.ts) and [`scripts/relay-deploy-guards.ts`](./scripts/relay-deploy-guards.ts) — guarded CI plan/deploy runner

## Local Development & Verification

This directory is an isolated `pnpm` workspace (separate from the root Papilot npm package):

```bash
cd infra/relay
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm test
```

### Share links

The [Share Worker](./src/shares/worker.ts) serves the reviewer app and API at
`share.papilot.ai` in production and `share-<stage>.papilot.ai` elsewhere.
It uses Relay's Hyperdrive connection, a private R2 bucket per stage and a
15-minute cleanup schedule. Relay only creates shares (`POST /v1/client/shares`,
with the account's Connect credentials); the author's Papilot and reviewers then
talk to the Share Worker with the author key or the link. A link has versions:
the author uploads the paper again as the next one, and the link stays the same.
Every version's PDF is kept, and counts toward the account's storage, until the
link ends and is purged.
A reviewer's comments reach the author when the reviewer sends them, not as they
are written. See the [share API and lifecycle](../../docs/share-links.md) for
the token scopes.

To run the local service, start at the repository root with Node 22.22+.
The first two commands build the viewer and can be skipped for API-only tests.

```bash
npm ci
npm run build:share
cd infra/relay
pnpm install --frozen-lockfile
node scripts/share-dev.ts
```

The server listens on `http://127.0.0.1:8791`. Use `PAPILOT_SHARE_PORT` to change
the port and `PAPILOT_SHARE_DATA` to choose a data directory (default
`~/.papilot-share-dev`). PGlite migrations run on startup. The database and
PDF files and existing links persist across restarts. Each run gets a new
development owner, so the storage quota and rate limits reset. The server refuses
`NODE_ENV=production`. Use disposable papers and keep this port local.

Development data is not carried over when the share tables' migration changes:
the server then refuses to start and names the data directory. Delete that
directory, or point `PAPILOT_SHARE_DATA` at a new one.

Start the local Papilot server with `PAPILOT_SHARE_DEV_URL=http://127.0.0.1:8791`
or create a share directly with the fixed development bearer. Never send
Connect credentials to the development service.

```bash
curl -sS http://127.0.0.1:8791/v1/client/shares \
  -H 'Authorization: Bearer papilot-share-dev' --json '{"title":"Draft"}'
```

The response includes the share id, an author key and a reviewer link. Treat the
key and the link as secrets. The link shows "not ready yet" until the share's
first version is uploaded, with its SHA-256 and page count:

```bash
curl -sS -X PUT "http://127.0.0.1:8791/api/author/shares/$SHARE_ID/versions/1/pdf" \
  -H "Authorization: Bearer $AUTHOR_KEY" \
  -H "X-Pdf-Sha256: $(shasum -a 256 paper.pdf | cut -d ' ' -f 1)" \
  -H 'X-Pdf-Pages: 12' --data-binary @paper.pdf
```

Sending the same file for the same version again changes nothing, and a version
never takes another PDF. A newer PDF goes to `versions/2/pdf`, and so on, one
after the other. A reviewer's comments show up for the author
(`GET …/shares/$SHARE_ID/changes`) once the reviewer has pressed **Send**, or
after `POST /api/s/send` with the reviewer's headers.
Rebuild the viewer after source changes. For in-process tests, import
`createShareDev(dataDirectory, origin)` from [share-dev.ts](./scripts/share-dev.ts)
and call `fetch(request)`, then `close()` when done.

### Reviewer sign-in

A reviewer can comment without an account, or sign in with a Papilot account so
their comments follow them across devices and carry their name and verified
email address. Sign-in is optional and off until a stage sets one variable:

| Environment variable    | GitHub variable                       | Value                                                   |
| ----------------------- | ------------------------------------- | ------------------------------------------------------- |
| `SHARE_OAUTH_CLIENT_ID` | `PAPILOT_RELAY_SHARE_OAUTH_CLIENT_ID` | Client id of the share viewer's Clerk OAuth application |

The identity provider is the stage's Clerk instance: the Share Worker derives
its address from `CLERK_PUBLISHABLE_KEY`. It exchanges the reviewer's
authorization code for their user id, name and verified email address, keeps
those in a session of its own and drops Clerk's tokens. It holds no client
secret. Without the variable, `GET /api/account` answers `"signIn": null` and
the viewer offers no sign-in; sessions from before the variable was removed
keep working.

When a sign-in fails after the reviewer returns from Clerk, the Worker logs
`share sign-in failed` with the step and its status, for example `token answered
400`. A wrong redirect URI or client id shows up there on every attempt.

Set it up once per Clerk instance, in the Clerk dashboard:

1. Under **OAuth applications**, create an application for the share viewer. Do
   not reuse the CLI or desktop application.
2. Turn on **Public** (the viewer is a browser app and keeps no secret) and
   **Require PKCE**.
3. Select the scopes `openid`, `profile` and `email`.
4. Add the redirect URI of each stage the instance serves, with the trailing
   slash: `https://share.papilot.ai/` for production and
   `https://share-staging.papilot.ai/` for staging.
5. Copy the client id into `PAPILOT_RELAY_SHARE_OAUTH_CLIENT_ID` of the stage's
   GitHub environment and deploy.

Never add this client id to `CLERK_ALLOWED_OAUTH_CLIENT_IDS`. That list names
the clients whose tokens Relay accepts as an account's Connect credentials; a
token issued to the share viewer must open nothing there. The deploy guard
refuses a configuration that lists the id in both.

The local service plays the identity provider itself, so sign-in works in a
checkout with no Clerk account: `/dev/idp/oauth/authorize` asks for a name and an
email address and signs in as that person. It exists only in
[share-dev.ts](./scripts/share-dev.ts).

## Deployment

Deployments are CI-only from `PapilotAI/papilot` `refs/heads/main` via [`.github/workflows/papilot-relay-deploy.yml`](../../.github/workflows/papilot-relay-deploy.yml):

1. Open **Actions → Papilot Relay Deploy → Run workflow** on branch `main`.
2. Choose `operation=plan` first to inspect the Alchemy plan, then `operation=deploy` with `stage=staging` or `stage=prod`.
3. Every deploy runs `node infra/relay/scripts/relay-deploy.ts`, which validates required variables, verifies PlanetScale SKU constraints, inspects the structured Alchemy plan, and refuses unsafe replacements or deletions unless explicitly allowlisted via `allow_plan_mutations`.

### GitHub Environments (`relay-prod` & `relay-staging`)

Both environments are restricted to `main` only and require:

- **Secrets**: `PAPILOT_RELAY_CLOUDFLARE_API_TOKEN`, `PAPILOT_RELAY_PLANETSCALE_API_TOKEN_ID`, `PAPILOT_RELAY_PLANETSCALE_API_TOKEN`, `PAPILOT_RELAY_AXIOM_TOKEN`, `PAPILOT_RELAY_CLERK_SECRET_KEY`, and `PAPILOT_RELAY_CLERK_WEBHOOK_SIGNING_SECRET` (required as the `user.deleted` webhook recovery path alongside in-band deletion queueing). When APNs is enabled, also set `PAPILOT_RELAY_APNS_PRIVATE_KEY` (and optional `PAPILOT_RELAY_FCM_SERVICE_ACCOUNT` for Android push).
- **Variables**: `PAPILOT_RELAY_CLOUDFLARE_ACCOUNT_ID`, `PAPILOT_RELAY_API_ZONE_NAME` (`papilot.ai`), `PAPILOT_RELAY_TUNNEL_ZONE_NAME` (`papilot.app`), `PAPILOT_RELAY_CLERK_PUBLISHABLE_KEY`, `PAPILOT_RELAY_CLERK_JWT_AUDIENCE` (`papilot-relay`), `PAPILOT_RELAY_CLERK_ALLOWED_OAUTH_CLIENT_IDS` (comma-separated allowlist of Clerk OAuth client IDs permitted for CLI/desktop OAuth fallback; empty disables OAuth fallback), `PAPILOT_RELAY_APNS_ENABLED` (defaults to `"true"` in the deploy workflow — explicitly set `"false"` when APNs push is unused, or configure the full APNs group: `PAPILOT_RELAY_APNS_ENVIRONMENT`, `PAPILOT_RELAY_APNS_TEAM_ID`, `PAPILOT_RELAY_APNS_KEY_ID`, `PAPILOT_RELAY_APNS_BUNDLE_ID`, and secret `PAPILOT_RELAY_APNS_PRIVATE_KEY`), `PAPILOT_RELAY_PLANETSCALE_ORGANIZATION`, `PAPILOT_RELAY_PLANETSCALE_CLUSTER_SIZE`, `PAPILOT_RELAY_PLANETSCALE_REPLICAS`, `PAPILOT_RELAY_PLANETSCALE_REGION`, `PAPILOT_RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT`, `PAPILOT_RELAY_WORKER_PLACEMENT_REGION`, `PAPILOT_RELAY_TUNNEL_CLEANUP_CONCURRENCY`, `PAPILOT_RELAY_AXIOM_ORG_ID`, `PAPILOT_RELAY_AXIOM_SHARE_PROD_DATASETS`, and stage-specific Postgres isolation variables (`PAPILOT_RELAY_PLANETSCALE_ISOLATE_LOGICAL_DATABASES` on prod; `PAPILOT_RELAY_PLANETSCALE_STAGE_BRANCH` and `PAPILOT_RELAY_PLANETSCALE_LOGICAL_DATABASE` on staging).

## Alerts

Axiom monitors defined in [`src/monitoring.ts`](./src/monitoring.ts) alert on elevated HTTP 5xx rates, link/tunnel provisioning failures, Cloudflare API pauses, and database connectivity errors. When an alert fires:

1. Check recent deployments in **Actions → Papilot Relay Deploy**.
2. Inspect the failing spans in Axiom filtered by `deployment.environment` (`prod` or `staging`).
3. Verify Cloudflare Tunnel API health, PlanetScale connection counts (`max_connections`), and Clerk JWKS/API availability.

## Manual Teardown

`relay-deploy.ts destroy` is intentionally blocked for `prod` and `staging` to prevent accidental deletion of active user tunnels and Postgres state. To tear down an environment manually:

1. Drain active links or revoke tunnels via the Cloudflare dashboard / API.
2. Back up the PlanetScale database branch (`t3coderelay`).
3. Remove the Worker, Hyperdrive config, Queues, and Durable Object bindings directly in Cloudflare and remove the Alchemy state object after confirming traffic is drained.
