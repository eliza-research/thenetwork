# Go-live handoff: Railway, GitHub, Cloudflare and Eliza

Instructions for an agent who takes over going live. Read this whole file first. Then read `docs/deploy.md` (the canonical deploy doc), `docs/design/eliza-conversation-layer.md`, the [product spec](../spec/product/README.md) and the [pilot plan](../spec/product/pilot.md).

Repo: <https://github.com/eliza-research/thenetwork> (public). Work from a fresh worktree of `origin/main`.

## 0. Founder decisions you are executing

- **The apps.** The Network is the product, and its agent is Eliza. The shared agent that used to be eliza.app's assistant is now The Network's agent, still named Eliza. It speaks for every app on the shared iMessage line:
  - ntwrk.party, the home page;
  - slop.date, dating, which launches first, in NYC;
  - friends.help, friends;
  - peon.biz, work.
- **eliza.app is just another entry into The Network**, like the four sites. Someone arriving through eliza.app joins The Network and is asked what they are looking for (friends, dating, work), or is routed by keyword. eliza.app is not a separate product with separate members.
- **Joining:** slop.date, friends.help and peon.biz are open to anyone. The Network (ntwrk.party) stays invite-only on the web. Members aged 13-17 can join. They are never matched for dates or work. The one exception is friendship introductions on friends.help and in the ntwrk `Friend` lane between teen-ready people aged 13 to 18 born at most 2 calendar years apart, and small friends.help groups at all-ages public places. They are on from the start; one staff member can stop them on every app ([network.md](network.md) 6.3, owner decision 2026-11-22, answers A2 to A5). A minor is offered friends only. All other matching is 18+. The age is the youngest reading the person has given; signup and the text line ask for the birthday (owner decision 2026-11-22).
- **Bans:** a banned person cannot rejoin, because the ban is on the phone number. Every join, login and inbound path must refuse a banned number.
- **Ratings:** Clef photo ratings are on, and the scores are never shown to anyone. The placeholder weights ship until fitted weights pass the P2 decision rule. They are on whenever `CLOUDFLARE_AI_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are set (owner decision 2026-11-22 removed `CLEF_RATINGS`). Clef is also the scam and harassment classifier for relayed messages.
- **STOP and HELP** on the shared line are answered by the service inside the gateway's signed `/internal/turn`. Only one system ever answers STOP. The service parses STOP inside `/internal/turn` and reports it as `consent` in the handled response; the gateway copies it into its send fence.
- **Review and model:** every introduction gets one recorded approval before any member hears of it. The review judge gives it (the strict rubric when the roster has a minor); staff decide only the items it holds, and a held item expires unsent (owner decisions D15 to D17 of 2026-11-22). Every LLM use is gpt-6-luna on Surplus.
- **Testing:** sims (`pnpm run sim`), integration tests and e2e tests. Do not add unit tests or smoke tests.

## 1. Hard rules for you

1. **Never type secrets.** That means passwords, API keys, tokens, auth tokens and webhook secrets. Do not type them into any web page, terminal prompt or file. The founder pastes them. You open the page, name the field and wait. You may create a token in a dashboard only if the founder copies it themselves; never read it back or store it.
2. **Never commit secrets** or personal data. The repo is public.
3. **Don't touch production DNS, a deploy, or the takeover flag without approval.** Changing production DNS, deploying, or flipping `NETWORK_TAKEOVER` for live eliza.app users needs the founder's explicit "yes" in chat for that step. Approval for one step does not carry to the next.
4. **Live sends stay off** until the go-live checklist (section 7) is green and the founder approves.
5. **Coordinate before acting.** Two other Claude sessions own parts of this. Message them before you act on their areas, and do not click through the same dashboards they are using:
   - **"Synthetic people simulator and visualizer"** owns the platform: backend service, Railway, Cloudflare Pages and sites, GitHub settings.
   - **"PRD review and technical planning"** owns the Eliza side: `@elizaos/plugin-network` (upstream in elizaOS/eliza), the Eliza Cloud gateway, the character and the takeover flag.
   - Use `ListAgents` and `SendMessage` to reach them.
6. Use `scripts/alchemy.sh` (Alchemy v2, primary Cloudflare deploy path) or `scripts/wrangler.sh` (read-only/emergency ops), never bare `alchemy` or `wrangler`. Both refuse changes unless `NTWRK_ALLOW_DEPLOY=1` is set; set that only for an approved step.

## 2. Accounts and where things live

| Thing | Where |
|---|---|
| Sites (4 Pages projects: `ntwrk-party`, `slop-date`, `peon-biz`, `friends-help`) | Cloudflare account **shawmakesmagic** (`CLOUDFLARE_ACCOUNT_ID` from env, not in the repo), managed by Alchemy v2 (`deploy/sites.alchemy.ts`, `alchemy.run.ts`) |
| DNS for ntwrk.party and peon.biz | Same shawmakesmagic account |
| DNS for slop.date and friends.help | Cloudflare account **Eliza Labs** (developer login). Domains move to shawmakesmagic after the 10-day transfer lock. Apex CNAMEs to `<project>.pages.dev` already exist. |
| Backend and Postgres | Railway project **the-network** (id `02295109-b29e-4e2c-b0d2-a2f5e88bb9e9`): service `backend`, `Postgres`, environment `production`. The backend is **not** connected to GitHub: it is deployed with `railway up --service backend --environment production --ci` from a clean `git archive origin/main` export (linked with `railway link`), built from `deploy/backend/Dockerfile` (`RAILWAY_DOCKERFILE_PATH`). `BUILD_ID` is set to the deployed commit, so `/healthz` and `x-network-build` name it. Domain: `api.ntwrk.party` (custom) only; the generated `*.up.railway.app` domain was deleted on 2026-10-11. |
| Observatory console (optional) | Cloudflare container Worker `network-observatory-<env>` via Alchemy v2 (`alchemy.run.ts`, `apps/observatory/deploy/worker.ts`), only behind Cloudflare Access on `console.ntwrk.party` |
| Eliza Cloud (gateway, shared agent) | elizaOS/eliza. See the maintained v3 release paths in section 7. |
| iMessage line | Blooio, one shared line. Its webhook must point at the **Eliza gateway**, and at nothing else. |
| CI and deploys | GitHub Actions `ci.yml` and `deploy-sites.yml` (Alchemy v2 via `scripts/alchemy.sh`). Environment `production` requires the founder's review and deploys only from `main`. |

## 3. Secrets the founder must paste (you prepare, they paste)

Status on 2026-10-09: **none of the founder-pasted secrets below are set yet**. Already set by the platform owner (generated, never printed): `PLATFORM_HASH_KEY`, `PLATFORM_PROXY_SECRET`, `PLATFORM_SESSION_SECRET`, `NETWORK_SERVICE_TOKENS` (admin@*), `NETWORK_DATABASE_URL` (service login, created at first boot), `MIGRATION_DATABASE_URL` (reference to Postgres), `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` (widget "The Network sites", created through the Cloudflare API for all four domains and their pages.dev names).

**Railway → the-network → backend → Variables** (sealed):

| Variable | Why | How the founder gets it |
|---|---|---|
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_VERIFY_SERVICE_SID` | Web login codes. The backend won't boot without them. | Twilio console |
| `CLOUDFLARE_AI_TOKEN` | Clef: photo ratings and relay scam checks | Cloudflare → API Tokens → custom token, Account → **Workers AI: Read** |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | Photo storage | R2 → Manage API tokens → **Object Read & Write**, scoped to the photo bucket |
| `BLOOIO_WEBHOOK_SECRET` | Not needed: with `NETWORK_CHANNEL=eliza_cloud` the backend does not serve `/webhooks/blooio` and ignores this value (the Eliza gateway owns the carrier webhook and checks its signature) | Leave unset on the backend |
| `NETWORK_PUBLIC_EVENTS_DATABASE_URL` | The public event catalog's ingest login. The backend does not boot without it in staging or production; each tick round refreshes the NYC Parks catalog as this login once a day (docs/deploy.md 2.3) | The platform owner creates the login (`network_events`, member of `network_public_event_ingest`) and seals the URL |
| `SURPLUS_API_KEY` | gpt-6-luna for any service-side model calls | Surplus |
| `SERVICE_TURN_SECRET` | Required: the backend does not boot in staging or production without it (32+ bytes UTF-8). Signs every Eliza ⇄ service call: the service's `/internal/turn`, `/internal/turn-receipt`, `/internal/set-state`, `/internal/signals`, `/internal/updates` and `/internal/relay`, and Eliza Cloud's `/api/internal/network/deliver`. HMAC per `packages/core/src/svc/svc-auth.ts`, verified against pinned Eliza v4 `@elizaos/plugin-network` (`eliza.lock.json`) by `pnpm run check:mirror` | 32+ random bytes, generated once; the same value goes in Railway `backend` and in Eliza Cloud. The platform owner can generate it into Railway; the founder copies it from Railway's Variables page into Eliza Cloud. |

**GitHub → eliza-research/thenetwork → Settings → Environments → production → Secrets:**
- `CLOUDFLARE_API_TOKEN`: an account-owned token for the shawmakesmagic account with **Account → Cloudflare Pages: Edit** only, and a 90-day TTL. The founder can run `gh secret set CLOUDFLARE_API_TOKEN -R eliza-research/thenetwork --env production` and paste it.
- `RAILWAY_TOKEN`: a project token for `production`, only if production deploys go through Actions (deploy.md 4, option b).

**Each Pages project** has `PLATFORM_PROXY_SECRET` already (done 2026-10-08, piped from the backend's value without printing it). Do not add a `BACKEND_ORIGIN` secret to a Pages project: the build bakes the origin in and a secret of that name breaks the Function upload.

**Eliza Cloud:** the takeover variables (`NETWORK_TAKEOVER`, the service URL, the signing secret) and the Blooio webhook secret. The Eliza-side owner lists the exact names.

## 4. Railway (non-secret steps you can do)

Follow `docs/deploy.md` section 2. Summary:

1. Non-secret variables, **already set**: `PLATFORM_ENV=production`, `OTP_PROVIDER=twilio`, `PORT=8790`, `STAFF_PORT=4848`, `SHUTDOWN_GRACE_MS=25000`, `CLOUDFLARE_ACCOUNT_ID`, `R2_BUCKET=ntwrk-photos`, `R2_ACCOUNT_ID`, `PHOTO_VIEW_BASE_URL=https://slop.date`, `BUILD_ID`, `RAILWAY_DOCKERFILE_PATH=deploy/backend/Dockerfile`. **Still to set:** `PHOTO_STORAGE=r2`, only after the founder pastes the R2 keys.
2. The private R2 photo bucket **exists**: `ntwrk-photos` in the shawmakesmagic account (no public access, no r2.dev URL).
3. **First boot** (approved step), once the founder has pasted the secrets:
   - Deploy `backend` from `main`: export a clean tree (`git archive origin/main | tar -x -C <dir>`), set `BUILD_ID` to the commit, and run `railway up --service backend --environment production --ci` in that directory. Watch the logs: a missing secret is named, and the service refuses to start. Current state (2026-10-11): main `33398b2` is deployed and healthy, with sends in dry-run. `STOP_HELP_OWNER` and `PLATFORM_DB_ENVIRONMENT_INIT` are removed. `LEAK_LABEL_KEY` is set.
   - The first healthy boot applies every migration as `MIGRATION_DATABASE_URL`, moves the database environment from dev to production, and creates the `network_backend` login from `NETWORK_DATABASE_URL` (`ensureServiceLogin`); the log shows `"msg":"service login","created":true`.
   - Check `https://api.ntwrk.party/healthz`. It must return 200 and the `x-network-build` header.
   - After the first healthy boot, delete `PLATFORM_DB_ENVIRONMENT_INIT`, then restart.
4. **Domain** (approved step):
   - Done on 2026-10-11: CNAME `api` → the Railway custom-domain target, **proxied**; the zone SSL/TLS mode is **Full (strict)**; the generated `*.up.railway.app` domain is removed, so Cloudflare is the only way in.
5. **Backups:**
   - Turn on Railway Postgres backups.
   - Do one test restore into a scratch database and record the result in `docs/runbook-platform.md`.
6. Optional: the observatory service behind Cloudflare Access (deploy.md 2.6).

## 5. Cloudflare Pages and DNS

1. **Pages projects.** All four exist and are deployed on `*.pages.dev`. Custom domains:
   - **slop.date, friends.help, peon.biz:** attached and serving 200. `www.peon.biz` is active too (verified 2026-10-08).
   - **ntwrk.party, www.ntwrk.party:** attached to the `ntwrk-party` Pages project. The retired domain is fully off (no Worker, Pages or Railway binding, mail forward disabled). Everything public uses ntwrk.party and api.ntwrk.party.
2. **slop.date and friends.help after the transfer lock (10 days):**
   - Move the domains from Eliza Labs to shawmakesmagic: Domain Registration → Move domain to account `CLOUDFLARE_ACCOUNT_ID`, then accept it in the destination account.
   - Re-create the CNAMEs if the zone moves, and re-check the Pages custom domains.
3. Run `pnpm run test:deploy` (offline `workerd` router check) and `node --import tsx --env-file-if-exists=.env sites/sites.ts` with `DEPLOY_TARGET=production` before any Pages deploy; the build refuses draft legal text and unfilled placeholders. Deploys go through `deploy-sites.yml` (Alchemy v2 `deploy/sites.alchemy.ts` via `scripts/alchemy.sh`) after the founder approves the `production` environment run. Preview Cloudflare changes locally with `pnpm run deploy:plan`.

## 6. GitHub

1. Make sure CI is green on `main`. It runs typecheck, `node --import tsx --env-file-if-exists=.env plugins/build.ts --check`, the sites production build, `pnpm run sim` (with a Postgres service, so the Postgres gates block), and the integration and e2e job with Postgres.
2. Branch protection on `main`: require CI, no force pushes. Any change to repo settings needs the founder's OK.
3. The `production` environment already exists, with the founder as required reviewer and `main` only. The repo variables are already set: `CLOUDFLARE_ACCOUNT_ID`, `BACKEND_ORIGIN=https://api.ntwrk.party`, `TURNSTILE_SITE_KEY`. `MCP_URL` is no longer read from a repo variable: `deploy-sites.yml` sets it to `https://{domain}/mcp` per site, the same default as `skills.config.ts`.
4. After the founder adds `CLOUDFLARE_API_TOKEN`, trigger `deploy-sites.yml` (manual dispatch, or a push to `main`). The founder approves the environment run, then the post-deploy check `deploy/smoke.ts` runs against all four sites.

## 7. Eliza live: eliza.app becomes an entry into The Network

The design is in `docs/design/eliza-conversation-layer.md`. Eliza v4 `@elizaos/plugin-network` lives upstream in `elizaOS/eliza` (`packages/plugin-network`) on `develop` and is pinned in `eliza.lock.json`. Run `pnpm eliza` to build and link `.eliza`. This repository has no plugin package and no eliza submodule. It keeps the wire contract in `packages/core/src/svc/contract.ts` and `svc-auth.ts`. Run `pnpm run check:mirror` to check the pin, Eliza v4 contract parity (`/internal/set-state`, `/internal/relay`, `/internal/updates`), and compiled `@elizaos/plugin-network` exports. The remaining turn, signal, and delivery routes stay owned locally in `packages/core/src/svc/contract.ts` until ported upstream.

```
iMessage (Blooio, shared line)
  → Eliza gateway (signed inbound, dedupe, consent fence)
      NETWORK_TAKEOVER=1 and the sender is allowed:
      → POST service /internal/turn  (signed, SERVICE_TURN_SECRET)
          handled → the service's replies, sent as one message; no model call
                    (STOP/START/leave come back as `consent` in the handled response and
                    are mirrored into the gateway fence)
          → POST service /internal/turn-receipt  (the gateway acknowledges the replies it sent)
          open    → Eliza Cloud agent turn with the service's context; the plugin's store is
                    service-backed (set-state, signals, updates; relay → /internal/relay with the Clef classifier)
Network service sends → POST Eliza Cloud /api/internal/network/deliver (signed)
                      → gateway /internal/deliver → Blooio, then appended to the member's agent history
```

**Maintained v3 release paths in elizaOS/eliza** use the protected `staging-v3` and `main-v3` branches.

- The **gateway** workflow publishes its own Cloudflare container and Worker. The gateway process reads the settings passed in `GATEWAY_RUNTIME_CONFIG`. [Gateway release workflow](https://github.com/elizaOS/eliza/blob/91ab72ffe1b0cb45d832cd2e0f7d26dc77ab4435/.github/workflows/deploy-gateway-webhook.yml#L397-L424) · [Runtime settings](https://github.com/elizaOS/eliza/blob/91ab72ffe1b0cb45d832cd2e0f7d26dc77ab4435/packages/cloud/services/gateway-container/cloudflare/worker.ts#L50-L90)
- The **Cloud API** and Shared runtime deploy through `cloud-cf-deploy.yml` and its protected release workflow. [Cloud release branch check](https://github.com/elizaOS/eliza/blob/91ab72ffe1b0cb45d832cd2e0f7d26dc77ab4435/.github/workflows/cloud-cf-deploy.yml#L396-L405)

**Environment variables:**

| Where | Variable | Value |
|---|---|---|
| Gateway | `NETWORK_TAKEOVER` | `1` enables Network handling for eligible messages. Unset or `0` keeps the gateway's existing route. |
| Gateway | `NETWORK_SERVICE_URL` | the service origin (Railway) |
| Gateway | `SERVICE_TURN_SECRET` | 32+ random bytes; the same value on all three |
| Gateway | `NETWORK_SHARED_PROJECT` | The existing Shared webhook project. It must match `ELIZA_APP_WEBHOOK_PROJECT`. |
| Gateway | `NETWORK_TAKEOVER_ALLOWLIST` | Required for the current Shared-line pilot. Use the approved test number that matches the ingress policy. An empty value keeps Shared messages on the existing route. |
| Gateway and Cloud API | `NETWORK_OWNED_INGRESS_POLICY` | The approved Shared pilot identity. The incoming phone and connector account must match the policy. Use the same approved identity on both services. |
| Gateway and Cloud API | `NETWORK_PERSONAL_CONTINUITY_ENABLED` | `true` enables the approved Shared pilot on both services. |
| Cloud API | `NETWORK_RELAY_ENABLED` | `1` enables the RELAY action on the service-backed store and permits the Shared runtime to admit new approved photo deliveries. Leave it off until the founder approves activation after the service's `/internal/relay` is deployed |
| Gateway | `NETWORK_RELAY_ENABLED` | The gateway needs its own `1` in `GATEWAY_RUNTIME_CONFIG` for new approved photo deliveries. This setting is part of the same founder-approved release |
| Cloud API (Workers secret) | `NETWORK_SERVICE_URL`, `SERVICE_TURN_SECRET` | same values. Without them the Cloud ignores the gateway's turn context and its own invite gate applies |
| Cloud API (existing) | `GATEWAY_INTERNAL_SECRET`, `ELIZA_APP_WEBHOOK_GATEWAY_URL`, binding `SHARED_RUNTIME_CONVERSATIONS` | already set for reminders. `/api/internal/network/deliver` uses them |
| Service (Railway) | `SERVICE_TURN_SECRET` | the same value; required, the backend does not boot without it |
| Service (Railway) | `NETWORK_CLOUD_DELIVERY_ORIGIN` | the Cloud API origin that serves `/api/internal/network/deliver`; required before Cloud sends are live |
| Service (Railway) | `NETWORK_CHANNEL` | `eliza_cloud`: the gateway owns the carrier and the backend stops serving `/webhooks/blooio` (404 `webhook_not_served`). It also makes the queued sends of every app real texts from the first deploy: the production start command in `deploy/backend/railway.toml` has no `--dry-run` (owner decision 2026-11-22, "Live from first deploy"; [docs/deploy.md section 6](deploy.md#6-go-live-checklist-real-sends-from-the-first-deploy)) |

**Prerequisites, all of which must be true before go-live:**

1. **Service.** `/internal/turn`, `/internal/turn-receipt`, `/internal/set-state`, `/internal/signals` and `/internal/updates` are served and signed (`deploy/backend/backend.ts`). `/internal/relay` is served too, on the upstream `RelaySendRequest`/`RelaySendResponse` contract, with `clefRelayClassifier` when the Workers AI token is set; production refuses to start without the Workers AI token and account, and in dev and staging without them the classifier cannot run, so every relayed text is blocked with the notice to try again (owner decision 2026-11-22, D18; packages/network/service/README.md). The shared-line adapter sends through `/api/internal/network/deliver`. Owner: platform.
   - Keep relay off until the Network endpoint is deployed in the target environment and the founder approves activation there. For approved photo delivery, record the active release revision and flag state on both surfaces. The readback needs only the flag state and revision.
     - **Cloud API and Shared runtime.** A readback of `1` verifies that the active Cloud configuration permits the text RELAY action and admission of new approved photo deliveries. [Cloud member store](https://github.com/elizaOS/eliza/blob/91ab72ffe1b0cb45d832cd2e0f7d26dc77ab4435/packages/cloud/shared/src/lib/network/member-store.ts#L29-L35) · [Shared runtime delivery gate](https://github.com/elizaOS/eliza/blob/91ab72ffe1b0cb45d832cd2e0f7d26dc77ab4435/packages/cloud/api/src/shared-runtime-conversation.ts#L1918-L1946)
     - **Gateway.** A separate readback of `1` verifies that the active gateway configuration permits new approved photo deliveries to pass its flag check before a dispatch claim. [Gateway delivery gate](https://github.com/elizaOS/eliza/blob/91ab72ffe1b0cb45d832cd2e0f7d26dc77ab4435/packages/cloud/services/gateway-webhook/src/internal-delivery.ts#L644-L695)
   - Record actual delivery separately. A receipt for a previously accepted delivery can remain readable when the flag is off. [Gateway replay and receipt test](https://github.com/elizaOS/eliza/blob/91ab72ffe1b0cb45d832cd2e0f7d26dc77ab4435/packages/cloud/services/gateway-webhook/__tests__/approved-photo-delivery.integration.test.ts#L148-L169)
2. **Plugin location (resolved 2026-10-09; updated for Eliza v4).** Founder decision: the plugin lives upstream as `@elizaos/plugin-network` (`elizaOS/eliza` `packages/plugin-network` on `develop`). `eliza.lock.json` pins the upstream commit, `pnpm eliza` links `.eliza`, and `pnpm run check:mirror` checks contract parity against `packages/core/src/svc/`.
3. **Merge.** Upstream source changes need founder approval and a reviewed PR.
4. **One STOP owner.** The Blooio webhook for the shared line points only at the Eliza gateway. Remove the old `ovh-eliza` webhook, which needs Blooio account owner approval. The service doesn't consume Blooio webhooks for the shared line.
5. **eliza.app as an entry.** The home page is `packages/app` in elizaOS/eliza; `scripts/check-homepage-public-readiness.ts` checks it.
   - The Eliza-side owner prepares the copy and CTA change as part of the same PR: Eliza is The Network's agent, with links to ntwrk.party and the apps.
   - The founder approves the wording.
6. **Existing eliza.app users.** This is the founder's decision; the engine owner proposed the wording.
   - They get a one-time notice on their next message.
   - Matching needs the normal Network join and consent, and minors follow the minors rule.
   - The service decides this. A known eliza.app user who isn't a Network member is a "handled" turn: the notice, then the join flow.
7. **The character.** It's "Eliza", speaking as The Network's agent, and must pass the Eliza-side owner's live eval.
8. **Tests green:**
   - `pnpm run sim`;
   - the service's `/internal/turn` integration tests against real Postgres (`packages/network/test/shared-agent.integration.test.ts`, `shared-actions.integration.test.ts`, `cloud-outbound.integration.test.ts`) and `pnpm run security`;
   - the Eliza side: gateway (`network-takeover.test.ts`), the Cloud deliver route, and the Workerd shared runtime.

**The go-live sequence.** The founder's explicit approval is needed at each starred step.

1. **Staging.** Configure the staging gateway and Cloud API for the same approved test identity. Verify that the gateway allowlist contains that number and that both services use the same signing secret and staging Network service. Then run the scripted conversations:
   - keyword join for each app;
   - no keyword → "friendship, dating or work?";
   - STOP, HELP, START and leave-one-app;
   - a banned number refused;
   - a minor joining but never matched while teen introductions are stopped, and never matched on slop.date or peon.biz;
   - love onboarding to a confirmed read-back;
   - a relay that goes through, and a scam that is blocked, with its sender told;
   - a service outage. The webhook should reopen with nothing sent, then succeed on Blooio's retry.
2. ★ **Production takeover for one test number.** Use the single founder-approved number bound to the production Shared ingress policy. Enable takeover for that number and verify that other Shared senders continue on the existing route. The backend sends real queued texts for every app from its first deploy (owner decision 2026-11-22, "Live from first deploy"): `deploy/backend/railway.toml` starts it without `--dry-run`, and `NETWORK_CHANNEL=eliza_cloud` with its credentials is the send channel. There is no shadow period.
3. ★ **Production takeover for everyone.** First release and certify gateway and Cloud support for all eligible Shared senders. The current v3 gateway requires a nonempty allowlist and one exact owned identity. Clearing the allowlist keeps all Shared senders on the existing route. After the founder approves the broader release, use its documented controls and watch for one hour. [Shared routing gate](https://github.com/elizaOS/eliza/blob/e495d298f215a94323c19cdb27a2d7d278c35821/packages/cloud/services/gateway-webhook/src/network-compliance.ts#L84-L93) · [Owned ingress check](https://github.com/elizaOS/eliza/blob/e495d298f215a94323c19cdb27a2d7d278c35821/packages/cloud/services/gateway-webhook/src/network-service.ts#L85-L102)
   - `/internal/turn` errors and latency (handled turns should take well under 1 s);
   - STOP handled once;
   - webhook reopen rate;
   - Blooio delivery failures under 2%.

**Rollback:**
- Set `NETWORK_TAKEOVER=0` on the **gateway**. It's a gateway variable, not a Cloud one. Traffic returns to the gateway's own path, where the gateway handles STOP itself. The Cloud needs no change; without the gateway's turn context it uses its own store and gates.
- Stop new proposals in the service: switch matching off for each app (`POST /apps/<app>/matching {"on":false}` on the staff API). Queued sends stay real; the production start command has no dry-run option.
- Roll back Railway or Workers deployments from their dashboards, or redeploy the previous SHA with the same workflows.

## 8. Go-live checklist (all must be true)

- [ ] All secrets in section 3 pasted by the founder. Nothing in the repo.
- [x] `api.ntwrk.party/healthz` 200, proxied, Full (strict); no `*.up.railway.app` domain.
- [ ] Postgres backups on; one restore tested.
- [x] Four sites serving 200 on their domains; ntwrk.party on Pages; `deploy/smoke.ts` passes.
- [x] CI green on `main`; `production` environment approval works.
- [ ] Blooio webhook points only at the Eliza gateway; STOP handled once, HELP answered. The backend has `NETWORK_CHANNEL=eliza_cloud`, its boot log says `"inbound":"eliza gateway"`, and `POST https://api.ntwrk.party/webhooks/blooio` gives 404 `webhook_not_served`.
- [ ] The founder has read docs/deploy.md section 6 and knows its two facts (owner decision 2026-11-22, which closes audit PER34 and SHA41): every app is approved and the production start command has no `--dry-run`, so `NETWORK_CHANNEL=eliza_cloud` makes the queued sends of all four apps real from the first deploy (owner decision 2026-11-22, "Live from first deploy"), and replies to signed turns are sent by the gateway for every app (so friends and career answer on the shared line once the gateway takes over). The boot log's `sends` line shows the intended channel.
- [ ] The staff API is reachable from the console (`NETWORK_SERVICE_URL` on the private network; reviews and safety work).
- [ ] Banned number refused on site join, OTP, inbound and eliza.app.
- [ ] Minors: join allowed, never rated, no number or photo relay; never matched on slop.date or peon.biz; while teen introductions are stopped, never matched and never relayed (sims plus one live check with a test number). Teen introductions are on at launch. The review judge approves each one with the strict rubric; staff approve only an item that the judge holds (spec/product/pilot.md, owner decision 2026-11-22, answers A2 to A5; owner decisions D15 to D17).
- [ ] Clef ratings on; scores never visible (check the console, probes, reveals and relay output).
- [ ] Relay: Clef classifier wired; a scam test message is blocked and the sender is told; an honest message passes.
- [ ] Monitoring and alerts on (uptime, heartbeat, send failures, review SLA, safety queue); cost alerts on.
- [ ] Existing eliza.app users get the one-time notice; nobody is enrolled in matching without consent.
- [ ] The founder has approved each starred step in section 7.

## 9. When you finish

- Update `docs/deploy.md` and `docs/runbook-platform.md` with what changed. Record current rollout evidence in the owner tracker.
- Tell both owners in one message what you changed. Report to the founder what is live, what is still off, and any secret you were waiting on.
