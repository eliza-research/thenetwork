# Deploy: the shared backend on Railway and the four sites on Cloudflare Pages

The Railway backend is the only backend deployment. The owner decision of 2026-11-22 removed the
inactive Cloudflare container backend (`deploy/cloudflare`, `BACKEND_ENABLED`). The Railway steps
below are the deployment and rollback path.

If the Workers `network-backend`, `network-backend-staging` or `network-backend-production` (cron every minute) exist in the ntwrk.party account, delete them with founder approval: `NTWRK_ALLOW_DEPLOY=1 scripts/wrangler.sh delete --name <worker>`. If none exists, record in the go-live log that none was deployed.

This is how The Network goes online. Read it with [runbook-platform.md](runbook-platform.md) (local dev) and [runbook-real.md](runbook-real.md) (the real network and its gates). The coordinator deploys. Sends are live from the first deploy when the channel is configured (owner decision 2026-11-22; section 6).

**User decisions this round (2026-10-08).**

- All four sites are deployed: ntwrk.party, slop.date, peon.biz and friends.help.
- **Hosting (founder decision 8, spec/product/source/founder-decisions.md; it supersedes "Workers static assets").** Each site is a classic Cloudflare Pages project in the ntwrk.party Cloudflare account (`CLOUDFLARE_ACCOUNT_ID`): `ntwrk-party`, `slop-date`, `peon-biz`, `friends-help` (production branch `main`, served on `<project>.pages.dev`). The forwarding of `/api/*`, `/mcp`, `/oauth/*` and `/.well-known/oauth-*` to the shared backend is an advanced-mode `_worker.js` that the build makes from `deploy/router.ts`, with `_routes.json` so only those paths run it.
- The shared backend is one process on Railway: `https://api.ntwrk.party`.
- slop.date and friends.help stay in the Eliza Labs Cloudflare account for 10 days; their DNS points at the `slop-date.pages.dev` and `friends-help.pages.dev` projects. Every config takes the account id from the environment (`CLOUDFLARE_ACCOUNT_ID`), default the ntwrk.party account.
- The backend treats each project's production name (`<project>.pages.dev`) as a host of its app (packages/platform `siteHosts`): the Origin check and Turnstile accept it, so a site works there before its own domain points at it. Preview deployments (`<hash>.<project>.pages.dev`) are not hosts.

## 1. What runs where

| Part | Where | Code | Public? |
|---|---|---|---|
| Sites (4 Pages projects) | Cloudflare Pages via Alchemy v2 (`deploy/sites.alchemy.ts`), one project per site, advanced-mode `_worker.js` | `deploy/sites.alchemy.ts`, `deploy/alchemy-sites.ts`, `deploy/router.ts`, `sites/sites.ts` (legacy `sites/<domain>/wrangler.toml` kept for fallback read-only ops) | Yes, on `<project>.pages.dev` and each site's domain |
| Shared backend | Railway service `backend` | `deploy/backend/` (`server.ts` wraps `packages/network/service`) | Port `PORT` on `api.ntwrk.party`. The staff port is private. |
| Postgres | Railway Postgres | migrations in `packages/db/` | No (private network only) |
| Observatory console | Cloudflare container Worker `network-observatory-<env>` via Alchemy v2 (`alchemy.run.ts`) | `alchemy.run.ts`, `apps/observatory`, `apps/observatory/deploy/` | Only through Cloudflare Access |
| Backup job | Railway cron service `backup` (daily) | `deploy/backup/` | No. It writes to a private R2 bucket. |

The backend process has two listeners:

| Listener | Bind | Paths |
|---|---|---|
| Public, `PORT` (8790) | `0.0.0.0` when `PLATFORM_ENV` is `staging` or `production`; `127.0.0.1` otherwise | `/api/*` (the platform public API), `/cal/*.ics` (private calendar invites), `/webhooks/blooio[/<app>]` (Blooio, signature checked; 404 `webhook_not_served` on both ports with `NETWORK_CHANNEL=eliza_cloud`), `/webhooks/luma` and work-email bounce webhooks, `/internal/turn`, `/internal/turn-receipt`, `/internal/set-state`, `/internal/signals`, `/internal/updates`, `/internal/relay`, `/internal/profile-review-*`, `/internal/calendar-*`, `/internal/profile-suggestion/*` (signed internal calls, `SERVICE_TURN_SECRET`; capped body sizes), `/mcp`, `/oauth/*`, `/.well-known/oauth-*` (the MCP server, packages/mcp, mounted by `server.ts`; a deployed backend does not start without it), `/healthz`, `/ops/metrics` |
| Staff, `STAFF_PORT` (4848) | `::` when deployed (Railway's private network may be IPv6 only); `127.0.0.1` otherwise | The staff API: `/health`, `/review`, `/safety/*`, `/matching`, `/holds`, `/invite`, `/apps/<app>/...`. Never on the public port. |

How a site request reaches the backend:

1. The visitor calls `https://slop.date/api/app`.
2. The slop.date Pages Worker (`_worker.js`) removes any proxy headers the client sent and signs new ones with `PLATFORM_PROXY_SECRET`: the visitor IP, the site host, and a timestamp (`packages/platform/src/proxy.ts`).
3. It forwards the request to `https://api.ntwrk.party/api/app`.
4. The backend checks the signature and the timestamp (60 s window) with `verifyProxyHeaders`. If they are valid and the host is a known site, the request's `Host` becomes `slop.date`, and that picks the app. The signed IP is used for the rate limits.
5. Any other request loses every proxy and forwarding header. Deployed (`PLATFORM_ENV` staging or production), an unsigned request to `/api/*`, `/mcp` or `/oauth/*` gets **421 `edge_required`**: a client that calls the origin directly never picks the app or the rate-limit bucket, whatever `Host` it sends.

## 2. Railway: the backend

### 2.1 Project and database (once)

1. In Railway, create a project named `the-network`. Create two environments: `production`, and `staging` (optional, but needed for previews).
2. Add a database: **New → Database → PostgreSQL**. Railway names it `Postgres` and exposes `DATABASE_URL` on the private network.
   - The migrations create roles (`network_service`, `platform_service` and others), so they run as Railway's default `postgres` user (a superuser): `MIGRATION_DATABASE_URL`.
   - **The service never runs as that user** (audit: a superuser skips row-level security and every grant). The service login is the user and password in `NETWORK_DATABASE_URL`. You do not create it by hand: on the first deploy (2.4, `PLATFORM_DB_ENVIRONMENT_INIT=1`), `server.ts` applies the migrations and then calls `ensureServiceLogin` (`deploy/backend/backend.ts`) as the owner. That function reads the user name and password from `NETWORK_DATABASE_URL` and, when no role has that name, runs the equivalent of:

     ```sql
     create role network_backend login password '<the password in NETWORK_DATABASE_URL>' nosuperuser nobypassrls nocreaterole nocreatedb;
     grant network_service to network_backend;
     grant connect on database <current database> to network_backend;
     ```

     The user name must be a plain lower-case identifier and not `postgres`. The password must be at least 24 characters (use 32+ random characters). A role that already exists is never changed: to change its password, use `alter role` in Railway's database console and then update `NETWORK_DATABASE_URL`. The boot log line `"msg":"service login"` shows `created: true` on the boot that made it. At every deployed boot, `server.ts` refuses to start when the service login is a superuser, has BYPASSRLS, or owns (or is a member of the owner of) a `platform` or `network` table.
   - Turn on backups for the Postgres volume (Railway Pro), and add the daily dump to R2 (section 8). Do both before the first real member joins, and run one restore drill (runbook-real.md section 8).
3. Do not enable Postgres's public TCP proxy. If someone needs it for a one-off task, turn it on, do the task, and turn it off again.

### 2.2 The backend service

1. **New → GitHub Repo →** this repository. Name the service `backend`.
2. Open **Settings → Config-as-code** and set the path to `/deploy/backend/railway.toml`. That file sets:
   - the Dockerfile builder (`deploy/backend/Dockerfile`);
   - the health check `/healthz` (120 s, so the first boot can apply every migration);
   - a restart on failure;
   - 30 s of draining after SIGTERM;
   - watch paths.
3. Deploys:
   - In **Settings → Source**, set the branch to `main`.
   - Turn on **Wait for CI**, so that `ci.yml` must pass first.
   - For production, see section 4: the founder approves each production deploy.
4. Leave the replica count at 1. More replicas are safe: each network ticks under its own advisory lock, and migrations run under the migration lock. But one replica makes logs and incidents simpler, and each replica pays for its own daily engine run: the engine run, with its model judge, computes without the lock, so a second replica can compute the same run, and only one commit keeps it (spec/runtimeUnit.md, "The engine runs on a snapshot outside the store lock").

**The image** (`deploy/backend/Dockerfile`):

- Base: `node:26.13.0-bookworm-slim`, pinned by its index digest and aligned with `.nvmrc`.
- `corepack pnpm install --frozen-lockfile --prod --ignore-scripts` installs the locked production dependencies and links the workspaces.
- The Node build stage generates design-system CSS and connector CSS before it copies the runtime files into the final image.
- Runs as the image's `node` user (uid 1000).
- `CMD ["node", "--import", "tsx", "deploy/backend/server.ts"]` runs in exec form and receives SIGTERM directly.
- `Dockerfile.dockerignore` sits next to the Dockerfile. BuildKit reads it, so the build context holds only `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `tsconfig.json`, `packages/`, `deploy/`, the design token compiler and the fitted Clef relay weights, and never `.env`. **Verify:** on the first Railway build, check that the build log shows a context of a few MB, not the whole repo. If Railway ignores the file, add the same rules to a root `.dockerignore`.

**What `server.ts` does at boot:**

1. It checks the environment. A deployed environment without its secrets does not start; the log names what is missing.
2. It applies pending migrations in one transaction under the advisory lock (`packages/db/migrate.ts`). `MIGRATE_ON_BOOT=0` skips this step.
3. It starts every network in `platform.networks`.
4. It opens both listeners and ticks each network once a minute.

**On SIGTERM:**

1. `/healthz` answers 503, and new work is refused.
2. The grace period starts and both listeners stop accepting connections.
3. Every unit of work and tick in flight finishes: it commits, delivers, and releases its advisory lock.
4. The pool closes.
5. If listener drain or tracked work reaches `SHUTDOWN_GRACE_MS` (25 s), the process closes open connections and terminates pending database sessions. That releases any locks they still hold. The process then exits 1.

**Logs:**

- One JSON object per line: `t`, `level`, `msg` and fields.
- `console.*` from any library goes through the same logger.
- Phone numbers are masked, and the fields `text`, `body`, `phone`, `code`, `token`, `secret`, `cookie` and `authorization` are dropped.
- The access log keeps the method, a route label without the query string or ids, the status, the time and the app.

### 2.3 Environment variables (service `backend`)

Set these in **Variables**. Mark each **secret** row as a sealed variable. Never put a secret in a file in the repo.

| Variable | Secret? | Production value | Notes |
|---|---|---|---|
| `PLATFORM_ENV` | no | `production` (`staging` in staging) | Required. It must match `platform.settings.environment` (section 2.4). Both entries refuse `PLATFORM_ENV=dev` with `NODE_ENV=production`. |
| `NETWORK_DATABASE_URL` | **yes** | `postgres://network_backend:<password>@${{Postgres.PGHOST}}:${{Postgres.PGPORT}}/${{Postgres.PGDATABASE}}` | The service login (2.1). Never the superuser: the boot check refuses it. |
| `MIGRATION_DATABASE_URL` | yes (reference) | `${{Postgres.DATABASE_URL}}` | The owner (superuser). Used only to apply migrations at boot, and once for `PLATFORM_DB_ENVIRONMENT_INIT`. With `MIGRATE_ON_BOOT=0` it may be unset. It must differ from `NETWORK_DATABASE_URL`. |
| `PORT` | no | `8790` | The public listener. Set it, so that Railway's domain targets this port. |
| `STAFF_PORT` | no | `4848` | Private only. `BACKEND_STAFF=off` turns the staff listener off. |
| `PLATFORM_HASH_KEY` | **yes** | 32+ random bytes, for example `openssl rand -base64 48` | Keys the phone and IP hashes. **Never rotate it after launch**: suppression and rate-limit rows are keyed by it. |
| `LEAK_LABEL_KEY` | **yes** | 32+ random bytes, for example `openssl rand -base64 48` | Keys the leak guard's log labels (core-6), so a stored label cannot be matched against guessed values. `loadConfig` refuses to start staging or production without it. Dev and the simulations stay unkeyed. |
| `PLATFORM_SESSION_SECRET` | **yes** | 32+ random bytes, for example `openssl rand -base64 48`; a value different from `PLATFORM_HASH_KEY` | Keys the stored website session hashes and, through a derived key, the sealed Eliza Cloud sign-in cookies (`createPublicApi`, `packages/platform/src/api.ts`). Required: staging and production refuse to start without it, with a value shorter than 32 characters, or with the value of `PLATFORM_HASH_KEY` (spec/bootPolicy.md `sharedBoot`: the combined backend through `backendBoot`, `main.ts` through `networkBoot` in `assertBootConfig`). Outside `PLATFORM_ENV=dev`, `createPublicApi` also refuses to build without it or with the value of the hash key; an empty value counts as unset, also when a caller passes it. Do not change it after launch: every website session ends. |
| `PLATFORM_PROXY_SECRET` | **yes** | 32+ random characters | The same value goes into each site Worker (section 3). Set `PLATFORM_PROXY_SECRET_PREVIOUS` (32+ characters) during zero-downtime key rotation. |
| `TELEMETRY_SALT` | **yes** (optional, Pages binding) | 32+ random characters | Keys daily rotating visitor hashes on `/_t` and `/r/*` (`deploy/router.ts`). When unset, the Worker derives a domain-separated HMAC-SHA256 subkey from `PLATFORM_PROXY_SECRET`. |
| `TELEMETRY_SINK_URL` | no | Optional Pages runtime binding | Use the HTTPS URL of the marketing service at `/api/webhooks/beacon`. Use HTTP only for loopback fixtures. Delivery fails if the remote binding has no signing secret. |
| `MARKETING_BEACON_SECRET` | **yes** when the remote sink is enabled | Separate high-entropy shared secret | Set the same secret on the marketing server and each participating Pages Worker. The Worker signs the request body. Keep the secret out of site builds, public variables and logs. |
| `TURNSTILE_SECRET_KEY` | **yes** | From Cloudflare Turnstile | One widget per site domain, or one widget listing all four |
| `TURNSTILE_SITE_KEY` | no (public) | The same Turnstile widget | Required: `loadConfig` refuses to start staging or production without it (spec/bootPolicy.md). The MCP sign-in page (`/oauth/authorize` on each site) shows the widget; it is the agent signup path of every SKILL.md. `server.ts` also refuses to start a deployed backend whose MCP server is off. The `oauth` schema is a migration (`9001_oauth_schema`, packages/mcp/db/oauth.sql); the service login only reads and writes it. The widget's hostnames: each domain, its `www` name and its `<project>.pages.dev`. |
| `MCP_PRIVATE_OPENAI_APPS` | no | unset | Development-only fictional pilot. Never set it in staging or production. The slop.date ChatGPT connector at `https://slop.date/mcp` is open to every person without a setting (owner decision 2026-11-22 removed `MCP_CUSTOM_CHATGPT_SLOP`). |
| `OTP_PROVIDER` | no | `twilio` | Required when deployed. Cloud sign-in sites use it too: it sends the code to the new number in a phone change (spec/phoneChange.md). Reviewed alternative: explicit `blooio` with existing `BLOOIO_API_KEY` and exact `BLOOIO_FROM`; no automatic fallback. |
| `NETWORK_CLOUD_AUTH_MODE` | no | **leave unset** (sign-in is by phone code). Turning on Eliza Cloud sign-in is a founder decision. | Read by `createPublicApi` (`packages/platform/src/api.ts`). Cloud sign-in is on exactly when the mode is set (owner decision 2026-11-22 removed `NETWORK_CLOUD_AUTH_ENABLED`; a value left in the environment is ignored). Another `NETWORK_CLOUD_AUTH_*` value without a mode stops the boot. Modes: `production-v1` (needs `PLATFORM_ENV=production`, `NETWORK_CLOUD_AUTH_LOGIN_ORIGIN=https://cloud.eliza.app`, `NETWORK_CLOUD_AUTH_API_ORIGIN=https://api.eliza.app`, `SERVICE_TURN_SECRET` of 32+ characters, `NETWORK_CLOUD_AUTH_SITE_ORIGIN` unset and `STAGING_SITE_ORIGINS` unset; it covers all four sites); `own-pages-fresh-person-v1` (needs `PLATFORM_ENV=staging`, the same two Cloud origins and secret, `NETWORK_CLOUD_AUTH_SITE_ORIGIN` unset, and `STAGING_SITE_ORIGINS` equal to the four `fresh-person.*.pages.dev` origins in `packages/core/src/svc/network-delegation.ts`); `staging-local` (only with `PLATFORM_ENV=dev`: `https://cloud-staging.eliza.app`, `https://api-staging.eliza.app`, `NETWORK_CLOUD_AUTH_SERVER_TOKEN` of 32+ characters and a loopback `NETWORK_CLOUD_AUTH_SITE_ORIGIN`, for one site). Any other mode, or a value that does not match its mode, stops the boot. **Effect when on:** `GET /api/auth/mode` answers `cloud`; `POST /api/auth/otp/start` and `/api/auth/otp/verify` answer 409 `cloud_auth_required`; sign-in and web join go through `/api/auth/cloud/start` and `/api/auth/cloud/callback`; in the two production modes the MCP connector grants need Cloud authority. A phone number change still sends a code to the new number through `OTP_PROVIDER`, and after it the person signs in through Cloud again (spec/phoneChange.md). The `oauth.grants.cloud_authority` column (migration `9001_oauth_schema`) must be applied first. Tests: `packages/platform/test/cloud-auth.pg.test.ts`, `packages/mcp/test/cloud-oauth-continuation.integration.test.ts`, `tests/e2e/browser-cloud-join.e2e.test.ts`. History: docs/results/2026-10-18-production-cloud-network-handoff.md. |
| `NETWORK_CLOUD_AUTH_LOGIN_ORIGIN`, `NETWORK_CLOUD_AUTH_API_ORIGIN`, `NETWORK_CLOUD_AUTH_SITE_ORIGIN`, `NETWORK_CLOUD_AUTH_SERVER_TOKEN` | token: **yes** | leave unset | Only with `NETWORK_CLOUD_AUTH_MODE`; the exact values each mode needs are in the row above. `NETWORK_CLOUD_AUTH_SERVER_TOKEN` and `NETWORK_CLOUD_AUTH_SITE_ORIGIN` are for the `staging-local` dev mode only. |
| `NETWORK_REVIEW_JUDGE_BUDGET_USD`, `NETWORK_REVIEW_JUDGE_MAX_REQUESTS` | no | `5`, `400` | The review judge's spend (dollars) and calls per app per UTC day, all replicas. It decides every opportunity before contact (owner decisions D15 to D17 of 2026-11-22: there is no review mode; `NETWORK_REVIEW_MODE` is removed and ignored). At a limit the item is held for staff. A value that is not positive refuses the start. Before the first deploy (D13: live from first deploy), the owner approves `pnpm run review-eval --live --budget-usd 1 --max-requests 90` and the record goes into `evals/review/qualified.json`; without it the prompt that approves contact, also with members aged 13 to 17, is not measured, health shows `reviewJudge.qualified: null` and the approval-rate alert has no record to compare. ([service README](../packages/network/service/README.md#review-judge-and-engine-judge)) |
| `NETWORK_ENGINE_JUDGE_BUDGET_USD`, `NETWORK_ENGINE_JUDGE_MAX_REQUESTS` | no | `2`, `200` | The engine judge's spend and HTTP attempts per app per UTC day. It is always on (`NETWORK_ENGINE_JUDGE` is removed); at a limit the engine uses heuristics. A value that is not positive refuses the start. |
| `PLATFORM_DEV_*` | no | **unset** | Dev-only switches. Both entries refuse to start in staging or production when any of them has a value. |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_VERIFY_SERVICE_SID` | **yes** (all three) | Twilio Verify | Codes only. These send verification codes, not network messages. |
| `NETWORK_SERVICE_TOKENS` | **yes** | `admin@*:<t>,reviewer@slop:<t>,...`, each token 32+ random characters | Staff tokens (review, safety, leak review, holds). Required: staging and production refuse to start without at least one token, or with a token shorter than 32 characters. In production every entry names its app (`role@app` or `role@*`). `NODE_ENV=production` counts as production for this check, also with `PLATFORM_ENV=staging`. |
| `NETWORK_SERVICE_CONSOLE_TOKEN` | **yes** | One of the tokens above | Only if the observatory console runs. When it is set, the staff API refuses the console staff steps (postings, employer and member verification, home help, member invitations, invitations, agent signals, privacy requests, held relay items, and the safety hold, ban, dismiss, lift, close and clear-minor routes) from any other token or without the signed-in person in `X-Network-Staff-Id` (403 `named_reviewer_required`; docs/runbook-real.md 4.5). When it is not set, in any environment, these steps accept a shared token and record the token as the actor. Review decisions, stopping an approval and the judged list accept a shared reviewer token in both cases and record the token. |
| `SERVICE_TURN_SECRET` | **yes** | 32+ random characters; the same value on the Eliza gateway and the Cloud API (docs/go-live-handoff.md section 7) | Required: staging and production refuse to start without it. It signs `/internal/*` (the Eliza gateway's turns) and the backend's calls to `/api/internal/network/deliver`. It must differ from every staff token: a deployed boot that finds it in `NETWORK_SERVICE_TOKENS` refuses to start (spec/bootPolicy.md, "Both entries refuse a deployment whose shared line or staff API could not work"; `main.ts` and the combined backend check the same rule). |
| `NETWORK_CHANNEL` | no | `eliza_cloud` once the Eliza gateway owns the shared line (production); unset before that | The inbound owner. With `eliza_cloud` the gateway owns the carrier webhook and the backend does **not** serve `/webhooks/blooio` on either port (404 `webhook_not_served`; spec/bootPolicy.md, "Exactly one system answers the carrier's inbound messages"). It is also the send channel: `eliza_cloud` or `blooio` makes the queued sends of every app real texts (spec/bootPolicy.md, "The configured channel alone decides whether a send is real"; owner decision 2026-11-22), and the boot is refused without that channel's credentials. Unset or any other value: every send is a dry run. The production start command has no `--dry-run`, so with `eliza_cloud` set the queued sends are real from the first deploy (owner decision 2026-11-22, "Live from first deploy"; section 6). `blooio` (the direct Blooio channel: the backend owns `/webhooks/blooio` and sends through the Blooio API) is not used in production. |
| `NETWORK_CLOUD_DELIVERY_ORIGIN` | no | The Eliza Cloud API origin, for example `https://www.elizacloud.ai` | Where the backend posts `/api/internal/network/deliver`. Required (with `SERVICE_TURN_SECRET` and `BLOOIO_FROM`) with `NETWORK_CHANNEL=eliza_cloud`; both entries refuse to start without it. |
| `NETWORK_PUBLIC_EVENTS_DATABASE_URL` | **yes** | `postgres://network_events:<password>@${{Postgres.PGHOST}}:${{Postgres.PGPORT}}/${{Postgres.PGDATABASE}}` | Required: staging and production refuse to start without it. The public event catalog's ingest login: create it once as the owner with `create role network_events login password '<24+ random>' nosuperuser nobypassrls; grant network_public_event_ingest to network_events; grant connect on database <db> to network_events;`. Each tick round refreshes the NYC Parks catalog as this login when the last scan is a day old (one process at a time, one retry an hour after a failure; spec/publicEventCatalog.md). The log line `public events` reports each scan; a failure logs `public_events tick failed`. |
| `BLOOIO_WEBHOOK_SECRET` | **yes** (a secret, but set only on the direct Blooio channel) | Leave unset in production: with `NETWORK_CHANNEL=eliza_cloud` the gateway checks Blooio's signature | Not required. Set it only on the direct Blooio channel (`NETWORK_CHANNEL` unset or `blooio`), where the backend owns `/webhooks/blooio`; there, without it, that route answers 503. With `NETWORK_CHANNEL=eliza_cloud` a value is ignored and the boot log warns. |
| `<APP>_BLOOIO_WEBHOOK_SECRET` | **yes** | Per-app lines only | Not needed with one shared line, and ignored with `NETWORK_CHANNEL=eliza_cloud` |
| `STOP_HELP_OWNER`, `STOP_HELP_GATEWAY_SECRET` | no | retired; ignored with a log line | The service answers STOP, HELP and START inside the signed turn (packages/network/service/README.md, "The Eliza seam"). Remove them from Railway when convenient. |
| `BLOOIO_LINE_DAILY_CAP`, `BLOOIO_LINE_NEW_CHATS_PER_DAY` | no | leave unset (200 and 20) until prototype P3 measures the line | The persisted queue's per-line caps on agent-started texts and new conversations in a rolling day. |
| `BUILD_ID` | no | leave unset | Railway's `RAILWAY_GIT_COMMIT_SHA` is used. Every response carries it in `x-network-build`. |
| `PLATFORM_DB_ENVIRONMENT_INIT` | no | `1` on the first deploy only, then delete it | Section 2.4 |
| `BACKEND_EXTRA_HOSTS` | no | **unset in production** (refused there) | Staging only: `<host>=slop,...` for a staging site host. The Pages production names (`<project>.pages.dev`) are built in. |
| `STAGING_SITE_ORIGINS` | no | **unset in production** | Optional staging-only JSON object: app ID to its exact HTTPS site origin. Use the same value in the backend and site build. |
| `SHUTDOWN_GRACE_MS` | no | `25000` | Keep it under `drainingSeconds` in railway.toml (30 s) |
| `PHOTO_STORAGE` | **yes** (staging and production) | `r2` | slop.date photos and photo relay (adults only). Staging and production refuse to start without `PHOTO_STORAGE=r2` (spec/bootPolicy.md, "A deployed backend keeps photos in private storage"); `local` is for dev only, and a dev backend without it runs with photos off. Members add photos through a one-time link that the Network sends by text (ADD PHOTOS, YES PHOTOS; spec/photoUploadLink.md): `https://slop.date/photos/add#<token>`. The `/photos/add` page (`apps/site/src/App.tsx`, `sites/sites.ts`) reads the token from the URL fragment, shows the photo consent, and posts multipart `photo` parts (1 to 4, at most 4 MiB each and 8 MiB in all) to `/api/photos/upload` with the headers `x-photo-upload-link: <token>` and `x-photo-consent: <consent version>`. The site router (`deploy/router.ts`) forwards `/api/photos/upload`. |
| `R2_ACCOUNT_ID` (or `R2_ENDPOINT`), `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | key: **yes** | A **private** bucket: no public access, no r2.dev URL | With `PHOTO_STORAGE=r2`, a missing value stops the boot (`photoStorageFromEnv`). Objects are under `photos/<key>`. A read of a missing key is no photo; any other bucket error is raised, so a rating never runs on part of the photos. **Test coverage:** the photo flows (`packages/platform/test/photos.test.ts`, `tests/e2e/photo-upload-link.e2e.test.ts`) use local disk storage (`LocalDiskPhotoStorage`). `packages/platform/test/photos.test.ts` also runs `R2PhotoStorage` (a signed put, get and delete under `photos/<key>`, a missing key, a refused read, and the delete on leave) against a local S3-compatible bucket. No test uses a real R2 bucket. After the first deploy with photos on, upload one test photo on staging and open it through a staff photo link before members use photos. |
| `PHOTO_VIEW_BASE_URL` | no | `https://slop.date` | Staff photo links (5 minutes, signed) go through the backend there. |
| (photo relay) | — | — | Photo relay to a match is on whenever photo storage is on (owner decision 2026-11-22; spec/photoRelayItem.md). It has no variables: the send notice is `PHOTO_SEND_NOTICE` in `packages/platform/src/photo-relay.ts` (a new text needs a new version), an automatic check (Workers AI `@cf/cloudflare/clef-flash`, the photo rater's `CLOUDFLARE_AI_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`) screens each photo after the receiver's yes and the staff users with the `safety` role for the app review only the photos that it flags or cannot check, and the links go to three one-step pages on the app's own domain: `/photos/check#<token>` (the sender checks the proposed photos and sends), `/photos/mine#<token>` (the sender sees each photo and who has it, and takes one back) and `/photos/view#<token>` (the receiver opens the released photos on the first browser that opens the link, with no time limit, until the sender takes them back; PHOTO LINK by text replaces the link). The pages post JSON to `/api/photos/page/open`, `/api/photos/page/image` and `/api/photos/page/answer` (`packages/platform/src/photo-pages.ts`); the site router already forwards `/api/*`. The boot log line `photo relay` shows `enabled`. The old variables `NETWORK_PHOTO_RELAY_NOTICE_VERSION`, `NETWORK_PHOTO_RELAY_NOTICE`, `NETWORK_PHOTO_RELAY_REVIEWERS` and `NETWORK_PHOTO_DELIVERY_ORIGIN` are removed; a value left in the environment is ignored. |
| `CLEF_WEIGHTS_PATH` | no | Unset: the placeholder Clef weights (status `on_placeholder`) until fitted weights pass the rule in docs/results/2026-10-09-clef-fitting.md. Set: a fitted weights file with a version and provenance. | A placeholder, a file without a version or provenance, or a file that does not parse is refused, and the backend does not start (`refusing to start: CLEF_WEIGHTS_PATH was refused`). |
| `CLOUDFLARE_AI_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` | **yes** (token) | A Workers AI token and the account id. | Photo ratings, the relay classifier and the photo relay check are on whenever both are set (in staging and dev without them, every relayed photo waits for a `safety` reviewer) (owner decision 2026-11-22 removed `CLEF_RATINGS`; a value left in the environment is ignored). Without the token nothing is rated (`off_env`); staging and dev then start, but the relay classifier cannot run, so every relayed text is blocked with the notice to try again (`platform:dev` and the simulator give the service a simulated classifier). Staging and production refuse the token without the account, and production refuses to start without both (spec/bootPolicy.md, "A deployed entry refuses a partial Workers AI setup, and production needs Workers AI"; owner decision 2026-11-22, D18: the relay classifier decides alone and a classifier that cannot run blocks the text). `server.ts` logs `photo rater` with its status and weights version at start. Never set the token in CI or `pnpm run sim`. Each rater try is a `photo_rating` row in the cost ledger (7.3). |
| `CLEF_MODEL` | no | `clef` | The photo rater model. `clef-flash` is cheaper. |
| `RELAY_CLEF_WEIGHTS_PATH` | no | `evals/relay/clef-relay-weights.json` (the image ships this file) | The fitted relay classifier weights. Since D18 the relay classifier and the rules decide alone, so this file is a launch setting. Unset: the built-in default weights. A file that does not parse or validate stops the start. The boot log line `relay classifier` names the weights version. |
| `RELAY_CLEF_MODEL` | no | leave unset (`clef-flash`) | The relay classifier model: `clef` or `clef-flash` (default). |
| `JUDGE_PROVIDER`, `JUDGE_MODEL`, `RECOMMENDER_PROVIDER`, `RECOMMENDER_MODEL` | no | leave unset (`surplus`, `gpt-6-luna`) | The review judge and the engine judge. Every LLM use is `gpt-6-luna`; health shows the qualification record of the judge model (`reviewJudge.qualified`). An unknown provider stops the start. |
| `NETWORK_CALENDAR_FREE_BUSY_SECRET` | **yes** (optional) | leave unset until Eliza Cloud serves calendar free/busy | Calendar scheduling through Eliza Cloud. With it, the backend needs `NETWORK_CLOUD_DELIVERY_ORIGIN` as an exact HTTPS origin. The secret has 32 or more characters and differs from `SERVICE_TURN_SECRET`, the console token and every staff token; otherwise the start stops. |
| `SURPLUS_API_KEY` | **yes** | Required in staging and production (or `OPENAI_API_KEY`) | gpt-6-luna through core's `chatJson`. Both entries refuse a staging or production start without a key for `JUDGE_PROVIDER` and `RECOMMENDER_PROVIDER` (default `surplus`), because the review judge and the engine judge are always on (owner decisions D15 to D17 of 2026-11-22). An unknown provider name refuses the start in every environment. |
| `BLOOIO_API_KEY`, `BLOOIO_FROM` | key: **yes** | `BLOOIO_FROM` with `NETWORK_CHANNEL=eliza_cloud`; the key only on the direct `blooio` channel | The channel credentials (section 6). `BLOOIO_ALLOW_SEND`, `NTWRK_LIVE_APPROVED` and `<APP>_LIVE_APPROVED` are removed (owner decision 2026-11-22: every app is approved); a value left in the environment is ignored. |
| `ALERT_WEBHOOK_URL` | **yes** | A Slack incoming webhook (or any HTTPS endpoint that takes a JSON POST) | Section 7.2. Unset: alerts are log lines only, and the boot log warns. |
| `ALERT_WEBHOOK_FORMAT` | no | `slack` for a Slack webhook, else leave unset (`json`) | `slack` sends `{ text }` only |
| `OPS_METRICS_TOKEN` | **yes** | 32+ random characters | `GET /ops/metrics` with `Authorization: Bearer <token>`. Unset: the route answers 404. |
| `OPS_HEARTBEAT_URL` | **yes** | The heartbeat URL of the uptime service (section 7.1) | A GET after each ops round (every minute) |
| `COST_BUDGET_DAILY_USD`, `COST_BUDGET_DAILY_USD_<APP>` | no | The founder's daily budget, in US dollars | Section 7.3. An alert at 80% and at 100%. |
| `COST_BLOOIO_LINE_MONTHLY_USD` | no | The line's monthly price from the Blooio contract | Unset: the line is not in the ledger. Other prices have defaults (7.3). |

Values used in local smoke runs (`ACfake`, `fake-turnstile`, `+1 555 01xx` numbers) must never reach Railway.

### 2.4 First deploy

1. Set the variables in 2.3 and add `PLATFORM_DB_ENVIRONMENT_INIT=1`. `NETWORK_DATABASE_URL` already names the service login and its password (2.1), although the role does not exist yet.
2. Deploy. The first boot applies every migration (as `MIGRATION_DATABASE_URL`, which creates the `network_service` role), sets the database environment, creates the service login from `NETWORK_DATABASE_URL` (`ensureServiceLogin`), and then runs the login check as that login. A new database says `environment = 'dev'` (migration 0003), and the service refuses to start under another `PLATFORM_ENV`. The flag moves `'dev'` to `PLATFORM_ENV` once. It never changes a database that already says staging or production.
3. In the deploy log, check:
   - `"msg":"migrations"` with `applied` > 0;
   - `"msg":"database environment","set":"production"`;
   - `"msg":"service login"` with `created: true` (or `false` when the role already existed);
   - one `"msg":"network"` line per network, each with `"sends"` naming the configured channel (`eliza_cloud`), or `dry-run` while `NETWORK_CHANNEL` is unset.
4. Delete `PLATFORM_DB_ENVIRONMENT_INIT`. Railway redeploys. The second boot must show `applied: 0`.

#### Cutover with an existing production database

Before you move traffic to a replacement backend, check that its effective
`PLATFORM_HASH_KEY` matches the key that serves the database. The same key
protects phone lookups, age floors, and suppression records.

In one authorized process, supply the key from the serving deployment as
`SOURCE_PLATFORM_HASH_KEY` and the effective key from the replacement as
`PLATFORM_HASH_KEY`. Use the existing private secret custody for both values.
Run this check before you switch traffic.

```sh
node -e '
const source = process.env.SOURCE_PLATFORM_HASH_KEY;
const target = process.env.PLATFORM_HASH_KEY;
const matches = Boolean(source) && source === target;
console.log(matches ? "Platform hash key matches." : "Platform hash key continuity check failed.");
process.exitCode = matches ? 0 : 1;
'
```

The check prints only the result. Continue only after it exits with status 0.
If a key is missing or the values differ, keep traffic on the serving backend
and reconcile the keys through private secret custody.

### 2.5 Custom domain `api.ntwrk.party` (Cloudflare DNS)

1. Railway: open service `backend` → **Settings → Networking → Custom Domain**. Enter `api.ntwrk.party` with target port `8790`. Railway shows a CNAME target (`<something>.up.railway.app`), and it may also show a TXT verification record.
2. Cloudflare (the ntwrk.party account, zone ntwrk.party) → DNS:
   - `CNAME api → <target>.up.railway.app`;
   - the TXT record, if Railway asked for one.
3. Proxy status:
   - Start with **DNS only** (grey cloud) until Railway shows the domain as active with its certificate.
   - Then switch to **Proxied** (orange cloud) and keep the zone's SSL/TLS mode at **Full (strict)**. Never use Flexible: it loops redirects and sends plain HTTP to the origin.
   - **Verify** after the switch that `curl -sI https://api.ntwrk.party/healthz` answers 200.
4. Delete Railway's generated `*.up.railway.app` domain, or never generate one. Without it, Cloudflare is the only way in.
5. Optional hardening: a WAF rule on `api.ntwrk.party` that blocks paths other than `/api/*`, `/webhooks/blooio*`, `/internal/*`, `/mcp*`, `/oauth/*`, `/.well-known/oauth-*`, `/healthz` and `/ops/metrics`.

Every Pages project calls `https://api.ntwrk.party` like any other client. Only the proxy secret makes the backend trust it.

### 2.6 Observatory console (staff, behind Cloudflare Access)

The console is the app in `apps/observatory`. It runs from the backend image as a Cloudflare container Worker (`apps/observatory/deploy/`): the Worker's container class sets the entrypoint `node --import tsx apps/observatory/src/server.ts --mode real`. It runs in real mode only (`OBSERVATORY_REAL_ONLY=1`): no game mode, no lab, and no simulator code. The image removes `packages/sim`, `judge`, `evals`, `worlds` and `plugin-network`, and the console imports game mode only on demand (`pnpm run sim` block `ops` checks both). Staff sign in through Cloudflare Access only. The console reads each app through that app's own read login. It changes nothing in the database: review, safety actions and the matching switch go to the backend's staff API (`NETWORK_SERVICE_URL`). The backend's Worker does not route the staff port, so without `NETWORK_SERVICE_URL` the console is read-only.

**Caution:** under `PLATFORM_ENV=production` or `staging`, the console refuses to start without Access (`OBSERVATORY_TRUST_CF_ACCESS=1` with the team and the audience). The Worker checks the same before it starts the container (`apps/observatory/deploy/settings.ts`): it refuses `OBSERVATORY_TOKEN`, `OBSERVATORY_TOKENS` and `OBSERVATORY_REVEAL_PII`, a missing Access team or audience, a missing allowed origin, a `PLATFORM_ENV` that does not match the deployment, and Railway-private database addresses. The Worker also refuses every request without a `Cf-Access-Jwt-Assertion` header before the container starts; the console then verifies the assertion itself. Staff tokens are allowed only with `PLATFORM_ENV=dev` and local databases.

1. Alchemy v2 (`alchemy.run.ts`) owns the Observatory Worker (`network-observatory-staging`, `network-observatory-production`) and its `ObservatoryConsole` container alongside the two private R2 buckets (`ntwrk-photos`, `ntwrk-backups`). `workersDev` is disabled so only the custom domain routes traffic. The configuration stays inactive (503) until `OBSERVATORY_ENABLED=true` is set; when `OBSERVATORY_ENABLED=true` in staging or production, `alchemy.run.ts` refuses to deploy without `OBSERVATORY_RUNTIME_CONFIG` (bound as a redacted Worker secret). Legacy `apps/observatory/deploy/wrangler.toml` stays only for read-only dry-run or emergency fallback via `scripts/wrangler.sh`.
2. Preview the Cloudflare plan (read-only, nothing uploaded): `pnpm run deploy:plan -- --stage production` (runs `scripts/alchemy.sh plan`). For local workerd verification, run `pnpm run test:deploy` or `pnpm run dev:cf`.
3. Create the read logins once, as the owner (Railway's database console), after the first migration. Use a new random password (24+ characters) for each:

   ```sql
   -- One read login per app: row-level security shows it that app's rows only (migrations 0004, 0010, 0020).
   create role console_ntwrk   login password '<p1>' nosuperuser nobypassrls; grant network_observatory_ntwrk   to console_ntwrk;
   create role console_slop    login password '<p2>' nosuperuser nobypassrls; grant network_observatory_slop    to console_slop;
   create role console_peon    login password '<p3>' nosuperuser nobypassrls; grant network_observatory_peon    to console_peon;
   create role console_friends login password '<p4>' nosuperuser nobypassrls; grant network_observatory_friends to console_friends;
   -- The cross-app person view (counts and trust levels only), the staff roles and the audit log.
   create role console_cross   login password '<p5>' nosuperuser nobypassrls; grant network_observatory_cross_app to console_cross;
   create role console_shared  login password '<p6>' nosuperuser nobypassrls; grant network_observatory to console_shared;
   create role console_audit   login password '<p7>' nosuperuser nobypassrls; grant network_observatory_audit to console_audit;
   do $$ declare r text; begin
     foreach r in array array['console_ntwrk','console_slop','console_peon','console_friends','console_cross','console_shared','console_audit'] loop
       execute format('grant connect on database %I to %I', current_database(), r);
     end loop; end $$;
   ```

4. Settings: one JSON object of strings in the Worker secret `OBSERVATORY_RUNTIME_CONFIG` (`<host>` is the externally reachable database host, port and name). The Worker sets `OBSERVATORY_REAL_ONLY=1`, `NODE_ENV=production`, `OBSERVATORY_HOST=0.0.0.0` and `PORT=4747` itself:

   | Variable | Secret? | Value |
   |---|---|---|
   | `PLATFORM_ENV` | no | `production` (the same as the Worker environment) |
   | `OBSERVATORY_ALLOWED_ORIGINS` | no | `https://console.ntwrk.party` (the console refuses any other Host or Origin) |
   | `OBSERVATORY_DATABASE_URL_NTWRK`, `_SLOP`, `_PEON`, `_FRIENDS` | **yes** | `postgres://console_<app>:<p>@<host>`, one per app |
   | `NETWORK_DATABASE_URL` | **yes** | `postgres://console_shared:<p6>@<host>` (staff roles from `platform.staff_roles`; the fallback read login) |
   | `OBSERVATORY_PLATFORM_DATABASE_URL` | **yes** | `postgres://console_cross:<p5>@<host>` |
   | `OBSERVATORY_AUDIT_DATABASE_URL` | **yes** | `postgres://console_audit:<p7>@<host>` |
   | `NETWORK_SERVICE_URL` | no | Optional: the backend's staff API. Leave it out for a read-only console. |
   | `NETWORK_SERVICE_TOKEN` | **yes** | The backend's `NETWORK_SERVICE_CONSOLE_TOKEN` value |
   | `OBSERVATORY_TRUST_CF_ACCESS` | no | `1` |
   | `OBSERVATORY_CF_ACCESS_TEAM`, `OBSERVATORY_CF_ACCESS_AUD` | no | The Zero Trust team name and the Access application's AUD tag |
   | `OBSERVATORY_ROLES` | no | Optional: `email:role@app,...`. Admins can also add rows to `platform.staff_roles`. |
   | `COST_BUDGET_DAILY_USD`, `COST_BUDGET_DAILY_USD_<APP>` | no | The same values as on the backend (section 7.3): the cost panel shows them |

   Never set `OBSERVATORY_TOKEN`, `OBSERVATORY_TOKENS` or `OBSERVATORY_REVEAL_PII` here (the Worker refuses them).
   Supply `OBSERVATORY_RUNTIME_CONFIG` in the authorized Alchemy deploy environment (`alchemy.run.ts` binds it as a redacted Worker secret) or store it via `NTWRK_ALLOW_DEPLOY=1 scripts/wrangler.sh secret put OBSERVATORY_RUNTIME_CONFIG --config apps/observatory/deploy/wrangler.toml --env production`.

5. Custom domain and Access:
   - First, in Cloudflare Zero Trust, create an **Access → Applications → Self-hosted** app for `console.ntwrk.party`. The policy allows the staff emails only. Session duration: 12 hours or less. Copy its AUD tag into `OBSERVATORY_CF_ACCESS_AUD`. Do this before the first active deploy, so that the hostname is never open.
   - Deploy (founder approval, `NTWRK_ALLOW_DEPLOY=1`): `NTWRK_ALLOW_DEPLOY=1 OBSERVATORY_ENABLED=true OBSERVATORY_DOMAIN=console.ntwrk.party OBSERVATORY_RUNTIME_CONFIG='<json>' BUILD_ID=<full-source-commit> pnpm run deploy -- --stage production --adopt --yes --no-input`. Every later active deploy needs `OBSERVATORY_ENABLED=true` and the current `BUILD_ID`.
   - The console verifies the Access JWT (`Cf-Access-Jwt-Assertion`) on every request: signature against the team's keys, audience, issuer and expiry (`src/staff.ts`). A request that did not come through Access has no valid JWT and gets 401.
   - The policy must require a second factor (the identity provider's MFA, or a hardware or software key), so that the JWT `amr` claim names `mfa` or at least two distinct methods. One method alone (for example `otp` from the Access one-time PIN) is not a second factor. The console answers `/api/me` without it, and refuses every other route and the socket with 403 `second_factor_required`.
   - Do not turn on `workers_dev` or preview URLs for this Worker.
   - To roll back, deploy again without `OBSERVATORY_ENABLED:true` (503 for every request).
6. **Verify:**
   - `curl -s -o /dev/null -w '%{http_code}' https://console.ntwrk.party/api/me` from a shell without an Access session gives 302 or 403 (Access stops it).
   - Sign in through Access in a browser. The header shows `real only` and your roles. Each app's Overview loads, and the label says `PRODUCTION DATA · read-only · PII scrubbed`.
   - The start line in the container log (`The Network Observatory →`) has no `#token=`.
   - **Metrics** shows the **Bias monitor (weekly)** panel (aggregates from the backend) and the **Cost (estimated)** panel (section 7.3) for analysts and admins.

### 2.7 Roll back

- **Code.** Railway → service → **Deployments**. Pick the last good deployment, open its menu, and choose **Redeploy** (Railway calls it a rollback). The old image starts. Overlap and draining handle the switch.
- **Schema.** Migrations only go forward. Each numbered migration must be additive (add columns and tables; never drop or rename something the previous build reads in the same release). Then the previous image still runs on the newer schema. A migration that cannot meet this rule needs a two-step release, written down in its PR.
- **Data.** Restore into a **new** database first: from the Postgres volume backup (Railway → Postgres → Backups), or from the daily R2 dump with `deploy/backup/restore.ts` (section 8.2). Compare, then switch `NETWORK_DATABASE_URL` and `MIGRATION_DATABASE_URL`. Never restore over the live volume.
- **Sites.** In the Cloudflare dashboard, Pages → the project → Deployments → an earlier production deployment → **Rollback** (section 3.2), or redeploy the previous commit.
- **Pages origin binding.** Record the project's previous plain-text `BACKEND_ORIGIN` before repair. A deployment rollback does not restore this project setting. Restore it separately only when needed; preserve every other binding, especially secrets. Do not restore a known broken origin.
- Write each rollback down in the incident log, with the build ids (`x-network-build`) before and after.

### 2.8 Check it locally before a deploy

With Docker or Podman, from the repository root:

```bash
docker build -f deploy/backend/Dockerfile -t network-backend .
# podman: podman build --format docker -f deploy/backend/Dockerfile --ignorefile deploy/backend/Dockerfile.dockerignore -t network-backend .

createdb -h localhost -p 54339 backend_smoke            # a database of your own on the dev cluster
pnpm run db:migrate -- --url postgres://$USER@localhost:54339/backend_smoke
psql -h localhost -p 54339 backend_smoke -c "create role backend_smoke_svc login nosuperuser nobypassrls; grant network_service to backend_smoke_svc; grant connect on database backend_smoke to backend_smoke_svc"
S=$(openssl rand -hex 24)
docker run -d --name backend-smoke -p 127.0.0.1:18791:8790 \
  -e PLATFORM_ENV=staging -e PLATFORM_DB_ENVIRONMENT_INIT=1 \
  -e MIGRATION_DATABASE_URL=postgres://$USER@host.docker.internal:54339/backend_smoke \
  -e NETWORK_DATABASE_URL=postgres://backend_smoke_svc@host.docker.internal:54339/backend_smoke \
  -e PLATFORM_HASH_KEY=$S -e LEAK_LABEL_KEY=$S -e PLATFORM_PROXY_SECRET=$S \
  -e TURNSTILE_SECRET_KEY=fake -e OTP_PROVIDER=twilio \
  -e TWILIO_ACCOUNT_SID=ACfake -e TWILIO_AUTH_TOKEN=fake -e TWILIO_VERIFY_SERVICE_SID=VAfake \
  -e BUILD_ID=local-smoke network-backend
curl -s localhost:18791/healthz          # {"ok":true,"build":"local-smoke","env":"staging"}
curl -s localhost:18791/api/app -H 'host: slop.date'   # 421 edge_required: only a signed router request names a site
curl -s -o /dev/null -w '%{http_code}\n' localhost:18791/review     # 404: no staff API on the public port
docker stop -t 30 backend-smoke          # exit code 0, "shutdown complete","clean":true
docker rm backend-smoke && dropdb -h localhost -p 54339 backend_smoke
```

Notes for this smoke:

- With Podman on macOS, the host is `host.containers.internal`.
- To call `/api/app` as each site, sign the headers the way the Worker does: `signProxyHeaders(secret, { method: "GET", path: "/api/app", host: "slop.date", ip: "203.0.113.5" })` from `packages/platform/src/proxy.ts`, then fetch with them.
- `deploy/backend/backend.test.ts` does all of this against a real boot of `server.ts`.

Without a container runtime, run `pnpm run start:backend` to build the CSS and start the service with the same variables (`localhost` for the host). Locally, without `PLATFORM_ENV=staging`, it binds `127.0.0.1` only.

## 3. Cloudflare Pages: the sites

Alchemy v2 (`deploy/sites.alchemy.ts`, `deploy/alchemy-sites.ts`, invoked via `scripts/alchemy.sh` and `.github/workflows/deploy-sites.yml`) owns all four Pages projects (founder decision 8):

- `deploy/alchemy-sites.ts` defines `ntwrk-party`, `slop-date`, `peon-biz`, and `friends-help`, rejects pull-request preview stages, validates `https://` `BACKEND_ORIGIN`, adopts existing projects with `RemovalPolicy.retain()`, deploys via pinned `wrangler@4.136.3` only when `NTWRK_ALLOW_DEPLOY=1`, and runs `deploy/smoke.ts` with exponential retries inside `VerifyPagesSite`. Legacy `sites/<domain>/wrangler.toml` files remain for read-only fallback inspection.
- `pnpm run sites:build <app>` writes `sites/<domain>/dist`: the pages, `_headers`, the skill files, `_worker.js` (the router, `deploy/router.ts`, bundled through `deploy/pages-worker.ts`: the default export only, as workerd requires, with the site's `APP_ID`, `SITE_HOST` and `BACKEND_ORIGIN` built in; a project variable still wins) and `_routes.json` (aligned with `RUN_WORKER_FIRST` in `deploy/router.ts`: retired settings and join paths, update handoff `/t/*`, first-party telemetry `/_t` and shortlinks `/r/*`, `/api`, `/api/*`, `/cal/*`, `/mcp`, `/mcp/*`, `/oauth/*`, and `/.well-known/oauth-*`; every other path is a static file).
- Run `pnpm run test:deploy` to verify the built `_worker.js`, static assets, signed forwarding, `/_t`, `/r/*`, `/t/<token>`, `scripts/alchemy.sh` guards, and `alchemy.run.ts` graph offline in `workerd`.
- The router answers 413 for a body over 9 MB and 503 `proxy_not_configured` without `PLATFORM_PROXY_SECRET`. It never forwards unsigned.

| Site | Pages project | Served on | Its own domain |
|---|---|---|---|
| ntwrk.party | `ntwrk-party` | `ntwrk-party.pages.dev` | `ntwrk.party`, `www.ntwrk.party`: Pages custom domains. (The retired domain is fully off: no Worker, Pages or Railway binding and no mail forward. Only `ntwrk-love.pages.dev` still redirects to ntwrk.party.) |
| slop.date | `slop-date` | `slop-date.pages.dev` | DNS in the Eliza Labs Cloudflare account points at `slop-date.pages.dev` (10 days) |
| peon.biz | `peon-biz` | `peon-biz.pages.dev` | Pages custom domain `peon.biz` |
| friends.help | `friends-help` | `friends-help.pages.dev` | DNS in the Eliza Labs Cloudflare account points at `friends-help.pages.dev` |

### 3.1 By hand (founder approval only)

```bash
pnpm run sites:build slop                                   # dist with _worker.js and _routes.json
# check it locally first (nothing is uploaded): scripts/wrangler.sh pages dev --port 8811 --binding PLATFORM_PROXY_SECRET=<test value> --binding BACKEND_ORIGIN=http://127.0.0.1:8790 (run in sites/slop.date)
# once per project: the same value as the backend
NTWRK_ALLOW_DEPLOY=1 scripts/wrangler.sh pages secret put PLATFORM_PROXY_SECRET --project-name slop-date
NTWRK_ALLOW_DEPLOY=1 scripts/wrangler.sh pages deploy sites/slop.date/dist --project-name slop-date --branch main
```

Notes:

- The projects exist: never pass `--force`, never create them again.
- `scripts/wrangler.sh` defaults to its dedicated login (`XDG_CONFIG_HOME=$HOME/.config/wrangler-ntwrk`). For the approved Pages migration into the existing Eliza account, set `NTWRK_WRANGLER_USE_OS_SESSION=1` to preserve Wrangler's normal OS session discovery (including an operator-supplied `XDG_CONFIG_HOME`). No credential is copied and no new authorization is requested. `CLOUDFLARE_ACCOUNT_ID` is still required and selects the target account. The session opt-in does not authorize changes: `pages deploy`, `pages secret put` and every other mutation still require `NTWRK_ALLOW_DEPLOY=1`; `deploy --dry-run --no-dry-run` still counts as a real deploy (the last value wins).

### 3.2 Roll back a site

Pages → the project → **Deployments** → an earlier production deployment → **Rollback**. `scripts/wrangler.sh pages deployment list --project-name <project>` lists them (read-only).

### 3.3 After each site deploy

```bash
for S in https://ntwrk-party.pages.dev https://slop-date.pages.dev https://peon-biz.pages.dev https://friends-help.pages.dev; do
  node --import tsx --env-file-if-exists=.env deploy/smoke.ts $S <app> --api                    # 13 checks, the same as CI
  curl -s $S/api/app; echo                                  # this site's app only
  curl -s -H 'x-network-proxy-host: ntwrk.party' $S/api/app; echo   # still this site's app (client copy removed)
done
curl -s https://api.ntwrk.party/api/app                      # 421 edge_required: the origin alone names no site
```

### Isolated staging site authorities

Use an isolated staging database, backend and Pages projects. Keep production data and secrets out of this environment.

Set `PLATFORM_ENV=staging`. Set `STAGING_SITE_ORIGINS` to one JSON object:

```json
{"ntwrk":"https://network-preview.example","slop":"https://slop-preview.example","peon":"https://peon-preview.example","friends":"https://friends-preview.example"}
```

Each value is an exact HTTPS origin. Production domains and ambiguous mappings are refused. The setting is refused in production.

Use the same object for the backend and site build. Set the build's `BACKEND_ORIGIN` explicitly to the isolated staging backend. A preview build must not fall back to the production backend. Map every app whose absolute URL appears in the generated pages or skills.

The configured site origin controls trusted routing, OAuth issuer and resource, application links, and Turnstile hostname checks. Register those hostnames on the staging Turnstile widget. Configure real staging phone verification separately. This setting adds no development OTP exception.

Keep sends and matching disabled.

This configuration does not create resources or enable automatic PR deployments. Do not run pull-request code with production deploy credentials. Production reviewer requirements remain unchanged.

An independent preview proves that environment only. It does not prove production hosting, Cloud SSO, shared account history or native delivery. Cloud staging authentication retains its own origin and callback requirements.

## 4. GitHub: secrets and the production environment

1. **Settings → Environments**:
   - Create `production`. Required reviewers: the founder. Deployment branches: `main` only.
   - Create `staging` (previews) with no reviewers.
2. Secrets per environment. Never use repository-level secrets for deploys, so that `ci.yml` stays secret-free:

   | Name | Environment | Value |
   |---|---|---|
   | `CLOUDFLARE_API_TOKEN` (secret) | production | Account-owned token for the ntwrk.party account: Account → Cloudflare Pages → Edit. TTL 90 days. The only Cloudflare secret `deploy-sites.yml` reads, and only in its deploy step. |
   | `CLOUDFLARE_ACCOUNT_ID` (variable) | production | Required: the ntwrk.party account id (all four projects). It is not in the repo. |
   | `BACKEND_ORIGIN`, `TURNSTILE_SITE_KEY`, `BACKEND_LIVE` (variables) | production | `https://api.ntwrk.party`, the public widget key, `true` once the API is live |

   There are no PR preview deployments: they ran pull-request code next to the deploy token and the production proxy secret (audit). `PLATFORM_PROXY_SECRET` is never a GitHub secret: it is set once per Pages project (3.1).
   | `RAILWAY_TOKEN` | production | A Railway **project token** for the `production` environment. Only if production deploys go through Actions (below). |

3. Railway production deploys. Pick one:
   - **(a)** Railway auto-deploys `main` with **Wait for CI**. This is simple, but it has no founder approval step.
   - **(b) Recommended.** Turn off auto-deploy for the production environment. A job in the sites' deploy workflow, `environment: production`, runs `railway up --service backend --environment production --ci` after CI passes. It then waits for `https://api.ntwrk.party/healthz` to report the new `build`.
   - Staging may auto-deploy.
4. Pin every action by full commit SHA. Never use `pull_request_target`. PRs from forks get no secrets.

## 5. Order of the first go-live

1. Railway: project, Postgres, the `backend` service, its variables, and the first deploy (2.4). `deploy/backend/railway.toml` sets `startCommand = "node --import tsx deploy/backend/server.ts"` with no `--dry-run`, and config as code overrides the dashboard. With `NETWORK_CHANNEL=eliza_cloud` and its credentials, the queued sends of all four apps are real texts from the first deploy (owner decision 2026-11-22, "Live from first deploy"; section 6).
2. `api.ntwrk.party` (2.5). Check `/healthz` and the build id.
3. `PLATFORM_PROXY_SECRET` set in each Pages project. Deploy slop.date first (decision 4), then ntwrk.party, peon.biz and friends.help (3.1 or `deploy-sites.yml`). Each answers on `<project>.pages.dev` at once.
4. Run the checks in 3.3 on every host.
5. The observatory console behind Access (2.6), the uptime monitor and the alert webhook (7), and the backup job with one restore drill (8).
6. DNS: slop.date and friends.help (Eliza Labs Cloudflare account) point at their `pages.dev` names; ntwrk.party and peon.biz move to Pages custom domains (3). The MCP server is on from the first deploy: the backend does not start without `TURNSTILE_SITE_KEY`.

## 6. Go-live checklist (real sends from the first deploy)

Do every item on each deploy to production. The configured channel alone decides whether a send is real (spec/bootPolicy.md, "The configured channel alone decides whether a send is real"). The owner approved every app and chose "Live from first deploy" on 2026-11-22, so there is no per-app approval and no shadow period: with `NETWORK_CHANNEL=eliza_cloud` (or `blooio`) and its credentials, the queued sends of all four apps are real texts from the first deploy.

- [ ] The backend runs as `node --import tsx deploy/backend/server.ts`, with no `--dry-run`. `deploy/backend/railway.toml` sets this `startCommand`, the same command as the Dockerfile `CMD`; do not set the service's config-as-code path to another file. `NETWORK_CHANNEL=eliza_cloud` is set; it is the send channel and makes the gateway the inbound owner. Railway shows the variables and the start command; check them, do not assume. `deploy/backend/backend.test.ts` ("the production start command has no dry-run option") pins the start command.
- [ ] The boot log shows `"channel":"eliza_cloud"`, the `sends` line shows `"channel":"eliza_cloud"`, and every `network` line shows `"sends":"eliza_cloud"`. The boot log has no `sends stay dry-run` warning.
- [ ] The `sends` line says `"inbound":"eliza gateway"` when the gateway owns the line, and `curl -X POST https://api.ntwrk.party/webhooks/blooio` gives 404 `webhook_not_served`. Exactly one system answers the carrier.
- [ ] The boot log has no `refusing to start` line and no `TURNSTILE_SITE_KEY`, `SERVICE_TURN_SECRET`, `NETWORK_SERVICE_TOKENS`, `NETWORK_PUBLIC_EVENTS_DATABASE_URL`, channel credential or `CLOUDFLARE_ACCOUNT_ID` error; it shows `"msg":"mcp","enabled":true`. Within a day of the first boot it shows one `public events` line, and `select checked_at from network.public_event_imports` is under a day old.

**What sends.** "Queued sends" are every text the backend sends through its channel adapter: proposals and probes, relayed messages, notices, reminders, digests, re-engagement, and replies on the direct Blooio webhook. They are real for every app exactly when the channel is `eliza_cloud` or `blooio`, there is no isolated staging route and the backend runs without the development option `--dry-run`; otherwise they are stored with status `dry_run`. "Turn replies" are the replies the backend returns in a handled `/internal/turn` response (onboarding, joining, STOP, HELP, leave, SHARE, command answers); the Eliza gateway sends them for every app, and no backend setting gates them. A person who texts "friends" or "peon" to the shared line gets live onboarding and command replies from that app as soon as the gateway takes over. `deploy/backend/backend.test.ts` ("the configured channel alone decides real sends") pins the channel decision.

**Matching in production.** Every app follows its registry row (`platform.networks.matching_enabled`) and the admin switch in every environment ([spec/runtimeUnit.md](../spec/runtimeUnit.md), "Runtime follow-up depends on the adapter and whether the tick ran"); friends and peon no longer need a live decision (owner decision 2026-11-22). `/health` reports `matchingAllowed`, and `POST /apps/<app>/matching {on:true}` answers 409 `matching_not_allowed` only when the registry row does not allow matching. The admin console shows the service's value.
- [ ] `select status, count(*) from network.messages where direction = 'outbound' and ts > now() - interval '1 day' group by 1;` shows real send statuses (and `refused_*` rows) and no new `dry_run` rows.
- [ ] `PLATFORM_ENV=production` and `select value from platform.settings where key = 'environment'` says `production`. The 555-01xx trigger is then on.
- [ ] `PLATFORM_DB_ENVIRONMENT_INIT` is gone from the variables.
- [ ] `curl https://api.ntwrk.party/healthz` gives 200 with the expected `build`. Each site's `/api/app` names its own app and gives the same `x-network-build`.
- [ ] `curl https://api.ntwrk.party/review` gives 404. The staff API is reachable only on the private network.
- [ ] `curl -H 'x-network-proxy-host: slop.date' https://api.ntwrk.party/api/app` gives 421 `edge_required`.
- [ ] The boot log has no `refusing to start` line, and `select rolsuper, rolbypassrls from pg_roles where rolname = '<service login>'` is `f, f`.
- [ ] No `*.up.railway.app` domain on either service.
- [ ] The logs of the last hour contain no phone number, message text, code or token. Search Railway's log view for `+1`, `555` and `"text"`.
- [ ] Matching is off where `platform.networks.matching_enabled` is false (slop and peon until their packs land). The boot log shows `"matching":"off"` for them.
- [ ] The Postgres backup ran at least once: the Railway volume backup, and the `backup` cron service's last run logged `"msg":"backup uploaded"`. The last restore drill (runbook-real.md section 8) passed within 30 days.
- [ ] The uptime monitor on `/healthz` and the heartbeat are green (7.1). A test alert reached the on-call channel (7.2).
- [ ] `curl -s -o /dev/null -w '%{http_code}' https://api.ntwrk.party/ops/metrics` gives 401 (404 if `OPS_METRICS_TOKEN` is unset).
- [ ] Twilio Verify is the only provider that can send anything (codes only). Blooio has no key on the service.

Turning sends on is a separate, written founder decision (runbook-real.md). It is not part of a deploy.

## 7. Monitoring, alerts and cost

What watches the backend, and who hears about it. Nothing here sends a member message.

### 7.1 Uptime check (external monitor)

The backend cannot report its own death. Use an external uptime service (for example Better Stack, UptimeRobot or a Cloudflare health check).

1. **HTTP monitor:** `GET https://api.ntwrk.party/healthz` every 60 seconds. Expect status 200 and the body to contain `"ok":true`. Alert after 2 failures in a row.
   - 503 `"status":"database"`: the database does not answer.
   - 503 `"status":"tick_late"`: a network has no recent completed tick after `TICK_LATE_MS` (default 15 minutes, or 3 ticks if the tick is slower). A skipped round uses the most recent stored tick from a peer. Skips alone do not refresh readiness.
   - 503 `"status":"draining"`: a deploy or a restart. One failure is normal; two in a row are not.
2. **Heartbeat monitor:** make a heartbeat in the same service. Put its URL in `OPS_HEARTBEAT_URL`. The backend calls it after each ops round (every minute). Set the grace period to 5 minutes. A missing heartbeat means the process is down, or its tick loop or its alert dispatcher stopped.
3. Optional: a second HTTP monitor on `GET https://api.ntwrk.party/ops/metrics` with the header `Authorization: Bearer <OPS_METRICS_TOKEN>`. Expect 200.
4. Send these monitors to the same on-call channel as the alert webhook (7.2).

### 7.2 Alerts (`deploy/backend/ops.ts`)

Every minute, inside the backend's tick, the ops round reads each network and the cost ledger, and checks these rules:

| Alert key | Level | When |
|---|---|---|
| `tick_late:<network>` | bad | No tick stored for the network for `ALERT_TICK_LATE_MS` (15 min). Covers another replica that holds the lock and hangs. |
| `send_failures:<network>` | bad | In 24 h, at least `ALERT_SEND_FAILURE_MIN` (5) sends failed, and at least `ALERT_SEND_FAILURE_RATE` (2%) of the sends that reached the provider. Dry-run and refused sends do not count. |
| `review_sla:<network>` | bad | A review item is past its deadline, or one expired unsent in 24 h |
| `safety_minor:<network>` | bad | A minor signal after contact with an adult in 24 h |
| `safety_report:<network>` | bad (urgent kind) or warn | A member report in 24 h. Urgent kinds: harassment, unsafe, scam, minor. |
| `safety_signal:<network>` | bad | Agent `safety_concern` signals (`POST /internal/signals`) that wait for a person in `GET /signals`. Posted again when the count goes up; a safety decision at `POST /signals/:id` clears it. |
| `precision:<network>` | warn | Shadow precision under 80% over 7 days: staff approvals of held engine items without edits, over staff approvals of held items and staff rejects (at least 20 decisions; PRD 32.8). Judge approvals do not count. |
| `review_judge_down:<network>` | bad | More than 10 review judge results of `cannot_run` in 24 h. Each such item waits for staff. Check the model provider key, the judge budget (`NETWORK_REVIEW_JUDGE_BUDGET_USD`, `NETWORK_REVIEW_JUDGE_MAX_REQUESTS`) and the provider status. |
| `review_judge_rate:<network>` | warn | With at least 20 judge decisions in 24 h, the judge approval rate (approved over approved and held) is more than 0.1 above the `mayApproveRate` of its qualification record (`evals/review/qualified.json`). No record for the running model and prompt version: no alert. |
| `turn_unconfirmed`, `turn_unresolved`, `deliver_unknown` | bad with a possible STOP or other compliance reply, else warn | A shared-line turn or a queued delivery that may have reached nobody (spec/opsAlertDispatch.md). What to do: [runbook-real.md](runbook-real.md) section 8.4. |
| `bias_report:<network>` | warn | The weekly bias monitor wrote a report with groups under 0.8x in the last 24 h. Counts only; the groups are in the console's bias panel. |
| `safety_action:<network>` | warn | A ban or a hold in 24 h |
| `line_safety` | bad | Blooio put the shared line under a safety action (`platform.line_safety`: review, reply_only, pause_new): new and agent texts wait; STOP and HELP still go. The text names the action and since when, never the number. |
| `leak_review:<app>` | warn | Texts parked for leak review wait for a person (`GET /queue/leak-review`, the console's held texts). Posted again when the count goes up. |
| `queue_outbound:<network>` | warn | `ALERT_OUTBOUND_BACKLOG` (50) or more messages wait for delivery |
| `queue_review:<network>` | warn | `ALERT_REVIEW_BACKLOG` (30) or more items wait for review |
| `budget:total`, `budget:<app>` | warn at `COST_BUDGET_WARN_SHARE` (80%), bad at 100% | Today's estimated cost (7.3) against the daily budget |
| `ops_read:<network>`, `line_read`, `cost_read`, `catalog_read`, `turn_read` | warn | The ops round could not read the network, the shared line, the ledger, the public event catalog or the shared-line turns |
| `catalog_stale` | warn | The public event catalog's last successful scan is older than one day and one retry hour, or this process has run that long with no successful scan (spec/opsAlertDispatch.md, "The catalog alerts when its last scan is older than a day and one retry"). The count is the scan age in hours. Check the `public_events tick failed` log lines and `NETWORK_PUBLIC_EVENTS_DATABASE_URL`. |

Dedupe and rate limit (`network.ops_alerts`, `network.ops_alert_posts`, migration 0020):

- An alert is posted when it starts, when it goes from warn to bad, and when a safety alert's count goes up. While it lasts, it is posted again every `ALERT_REPEAT_MS` (6 hours). When it ends, one "resolved" notice is posted.
- The state is in the database, so a deploy, a restart or a second replica does not post an alert again. One replica at a time runs the round (an advisory lock).
- All notices of one round go in one POST. At most `ALERT_MAX_PER_HOUR` (12) posts an hour. Held notices go out in a later round. A failed POST is retried in the next round.
- The POST body is `{ "text": ..., "source": "the-network-backend", "env": ..., "build": ..., "alerts": [{ "key", "level", "count", "text", "state" }] }`. A Slack incoming webhook shows `text`. With `ALERT_WEBHOOK_FORMAT=slack` only `{ "text" }` is sent.
- Alerts hold network ids and counts only: never a member id, a name, a phone number or a message. The safety team opens the console for the details.
- Without `ALERT_WEBHOOK_URL`, each notice is a log line `"msg":"alert"` with `key`, `level`, `count` and `state`. A Railway log alert on that text is a fallback.

**Test the webhook** after each change of the URL. In staging, set `ALERT_REVIEW_BACKLOG=1` while one item waits for review. Wait one minute and check the channel. Then remove the variable: the "resolved" notice follows.

`GET /ops/metrics` (public port, `OPS_METRICS_TOKEN`) returns the same snapshot: per network the age of the last tick, the review and send queues, the sends of 24 h by outcome, SLA misses and safety counts; today's cost per app with each budget line; and the open alerts.

### 7.3 Cost ledger (`packages/network/service/cost.ts`)

Every costed event is a row in `network.cost_ledger` (migration 0020): the app, the UTC day, the kind, the provider, the quantity and the cost in US dollars. Rows hold codes and counts only.

| Kind | Recorded when | Price (USD) | Override |
|---|---|---|---|
| `otp_verify` | Twilio Verify sends a login code | 0.058 per code | `COST_TWILIO_VERIFY_USD` |
| `photo_rating` | The Clef rater is called for a member (not for a refusal) | 0.000425 per photo (0.0017 for 4 photos) | `COST_CLEF_PHOTO_USD` |
| `llm` | An LLM call is priced by the provider (`CostLedger.llmHooks(app, purpose)` on a core client) | The provider's own price (Surplus reports it) | none |
| `sms_fallback` | A queue receipt records an accepted SMS, or a legacy message records `fell_back` without that receipt | 0.0083 per message | `COST_SMS_USD` |
| `blooio_line` | Once a day, app `shared` | `COST_BLOOIO_LINE_MONTHLY_USD` / 30 per line | `COST_BLOOIO_LINES` (default 1) |

- The review judge and the engine judge are wired into `CostLedger.llmHooks` in staging and production (section 2.3). Any additional service LLM path must also use `defaultLLM(svc.cost.llmHooks("<app>", "<purpose>"))` so every call is recorded in the ledger.
- Budgets: `COST_BUDGET_DAILY_USD` for every app together, `COST_BUDGET_DAILY_USD_<APP>` per app (`_SHARED` for the line). The ops round alerts at 80% and 100% of a budget (7.2). The day is the UTC day.
- The console's **Metrics → Cost (estimated)** panel shows the app's cost per day and kind for 14 days, today's shared line, and each budget line (set the same budget variables on the console). Each app's read role reads its own rows and the shared ones.
- The prices are estimates. Compare the ledger with the Twilio, Cloudflare, Blooio and Surplus invoices each month, and change the overrides when they differ.

## 8. Backups and restore

Two backups, so that one failure does not lose the data:

1. **Railway volume backups** (Railway Pro): Railway → Postgres → **Backups**. Turn on the daily schedule. Railway keeps them with the volume.
2. **A daily dump to R2** (`deploy/backup/`): a logical dump outside Railway, with exact row counts to check a restore against.

### 8.1 The backup job

- **R2 bucket:** create `ntwrk-backups` in the ntwrk.party Cloudflare account. It must be private: no public access, no r2.dev URL, no custom domain. Add a lifecycle rule that deletes objects after 35 days. Make an R2 API token with **Object Read & Write** on this bucket only. Never use the photo bucket or its token.
- **Service:** in Railway, **New → GitHub Repo →** this repository, named `backup`. Set Config-as-code to `/deploy/backup/railway.toml`. It builds `deploy/backup/Dockerfile` (Postgres client tools and Node 26) and runs `node --import tsx --env-file-if-exists=.env deploy/backup/backup.ts` every day at 07:15 UTC (cron service).
- **Postgres version:** the image's `PG_MAJOR` build argument (default 18) must be the Railway server's major version or newer (`select version();`). `pg_dump` refuses a newer server.
- **Variables:**

  | Variable | Secret? | Value |
  |---|---|---|
  | `BACKUP_DATABASE_URL` | **yes** | `${{Postgres.DATABASE_URL}}` (the owner: it reads every table and dumps the roles) |
  | `BACKUP_R2_ACCOUNT_ID` (or `BACKUP_R2_ENDPOINT`) | no | The ntwrk.party account id |
  | `BACKUP_R2_BUCKET` | no | `ntwrk-backups` |
  | `BACKUP_R2_ACCESS_KEY_ID`, `BACKUP_R2_SECRET_ACCESS_KEY` | **yes** | The bucket token |
  | `BACKUP_PREFIX` | no | R2 path prefix. The default is `postgres/<PLATFORM_ENV>`. The Railway production backup service currently uses `prod`. |
  | `BACKUP_ENCRYPTION_KEY` | **yes** | At least 32 random bytes (for example `openssl rand -base64 48`). A person makes it and keeps a copy outside Railway (the founder's password manager): without it no backup can be read. The job refuses to upload without it, unless `PLATFORM_ENV=dev`. |
  | `BACKUP_PUBLIC_PROBE_URLS` | no | Optional: comma-separated public base URLs that could serve the bucket (an r2.dev URL or a custom domain, if one was ever turned on). The privacy check reads the probe object through each of them too. |
  | `BACKUP_HEARTBEAT_URL` | **yes** | Optional HTTPS URL for the backup heartbeat monitor (7.1). Use a separate monitor for each environment, with a period of 1 day and a grace of 2 hours. The job calls it after the complete upload. |

- **What one run does:** it opens a read-only snapshot, records row counts for `network`, `platform`, `notify`, `oauth` and `public` in `rowCounts`, and for `analytics` and `marketing` in `additionalRowCounts`. It runs `pg_dump --snapshot` on the same snapshot, so the counts and the dump agree. A restore checks both fields when present and uses `rowCounts` for older manifests. It dumps the roles without passwords. Before it uploads, it checks that the bucket is private: it writes a probe object, reads it without credentials at the S3 endpoint and at each `BACKUP_PUBLIC_PROBE_URLS` base, and deletes it. Each probe accepts HTTP 401, 403, or 404. The S3 probe also accepts the R2 HTTP 400 response with XML error code `InvalidArgument` and message `Authorization`. For any other response or no response, the run stops before it uploads the dump. Then it encrypts `db.dump` and `roles.sql` with AES-256-GCM (key from `BACKUP_ENCRYPTION_KEY` through HKDF-SHA256) and uploads `db.dump.enc`, `roles.sql.enc` and `manifest.json` (last) to `<BACKUP_PREFIX>/<UTC time>/`. The manifest holds row counts, the source host and port, and the key id (a hash, not the key). A prefix with a `manifest.json` is a complete backup.
- **The privacy check has a limit on R2.** The S3 endpoint always asks for credentials, so the check finds a public bucket only through a URL in `BACKUP_PUBLIC_PROBE_URLS`. A person must still check once, in the Cloudflare dashboard, that the bucket has no r2.dev URL and no custom domain.
- **Logs:** one JSON line per step: `"msg":"dump"` (bytes, tables, rows) and `"msg":"backup uploaded"`. A dump or upload failure logs `"msg":"backup failed"` and exits 1. Send a missed heartbeat alert to the same on-call channel as 7.1.
- **Check the scheduled heartbeat.** Find the scheduled `backup` run. Check that `backup uploaded` has `encrypted:true` and is followed by `heartbeat` at level `info` with a 2xx status. Match that time to the receipt in the same environment's monitor. In the incident log, record the environment, scheduled run, backup prefix, and receipt time. Keep the monitor URL private.
- **Investigate a missed heartbeat.** If the job did not run, check its cron schedule. If it logged `backup failed`, fix the reported step, then rerun the job by hand. After `backup uploaded`, the backup is complete. A `heartbeat` warning records a non-2xx response and `heartbeat failed` records a transport error. For either warning, or when there is no heartbeat result, check that the service has the correct HTTPS monitor URL and check the monitor's status.
- **Caution:** the dump holds member data (phone numbers, messages). Only the founder and the on-call engineer may download one, and only to restore it (runbook-real.md section 8). Delete local copies after the drill.

### 8.2 Restore

`deploy/backup/restore.ts` restores a backup into a **new** database and compares the row counts in `network`, `platform`, `notify`, `oauth`, and `public` with the manifest. It refuses a database that exists, the live names (`railway`, `network`, `postgres`), and the source's own database on the source server. It downloads an encrypted backup and decrypts it with `BACKUP_ENCRYPTION_KEY` (a wrong key or a changed file stops it).

A restore never changes a role or a privilege on the source server:

- The drill (the default) runs `pg_restore --no-owner --no-privileges`: no `ALTER OWNER`, `GRANT` or `REVOKE`. The tables belong to the login that ran the restore. Run the drill with the owner login (`postgres` on Railway), because some tables force row-level security.
- `--keep-privileges` (a real recovery, runbook-real.md 8.3) keeps the owners and grants. They apply to the objects of the new database only. A recovery also needs `--replay` (with `RESTORE_SOURCE_DATABASE_URL`, a login that can read the source database: the erasures, STOPs, leaves and bans after the backup are replayed, docs/runbook-privacy.md section 3) or `--source-lost`. Each restored text that waits, is parked for leak review or is in doubt takes the source's outcome. A waiting or parked text that the source does not show ends as expired, and a text in doubt keeps its restored state, so a recovery never sends a text again and staff cannot release a parked text twice (spec/databaseRestore.md, "A restored text that is not settled takes the source's outcome, or ends").
- `--roles` runs `roles.sql` (`CREATE ROLE` and `ALTER ROLE` for the whole server). It is refused on the source server, and on any server when the backup does not name its source. Use it only to rebuild an empty replacement server.

For `--r2 latest`, use the same `BACKUP_PREFIX` as the backup service. If the service uses the default, use `postgres/<PLATFORM_ENV>` for that service's environment. You can also pass the full prefix from the backup log to `--r2`. New run names include the UTC start time to the millisecond and a unique suffix.

```bash
# RESTORE_DATABASE_URL: an owner login on the target server (any database; usually the maintenance one).
RESTORE_DATABASE_URL=... BACKUP_R2_ACCOUNT_ID=... BACKUP_R2_BUCKET=ntwrk-backups BACKUP_R2_ACCESS_KEY_ID=... BACKUP_R2_SECRET_ACCESS_KEY=... \
  BACKUP_PREFIX=... BACKUP_ENCRYPTION_KEY=... \
  node --import tsx --env-file-if-exists=.env deploy/backup/restore.ts --r2 latest --db restore_drill_20261008
# or a backup on disk: --from <dir with manifest.json>
```

Exit 0 and `"msg":"restore checked","mismatches":0` mean the checked table counts match the manifest. The drill procedure, and how to switch the service to a restored database, are in runbook-real.md section 8. `pnpm run sim` (block `ops`, tracked) runs the same backup and restore on the dev Postgres each time.

