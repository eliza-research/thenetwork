# Live External World Emulation & Unified Local Stack

**Date:** 2026-12-06  
**Branch / Base:** `b29405eb6`  
**Scope:** Unified full-stack local emulation (`pnpm run dev:emulate`), shared `MockServicesServer` attachment, live External Citizens World across 16 behavioral archetypes, Observatory & Marketing control planes, and offline E2E + real-browser QA.

## 1. Architecture Summary

Every local service now shares one loopback Digital Twins server (`MOCK_SERVICES_URL`, default `http://127.0.0.1:4999`) and one local Postgres database (`:54339`) with zero external network calls and zero live API keys.

### Unified Process & Port Topology (`scripts/lib/emulate-stack.ts`, `scripts/emulate-dev.ts`)

| Service | Default Port | Ephemeral Test Port | Role |
|---|---:|---:|---|
| Mock Services + External Citizens World | `4999` | `:0` | Loopback Digital Twins, root-mounted R2/Cloud listeners, `/__control/citizens*`, Fault Armory |
| Platform Public API & MCP | `8790` | `:0` | `/api/*`, `/webhooks/blooio`, `/webhooks/luma`, `/webhooks/work-email`, `/mcp`, `/oauth/*` |
| Network Service Staff API | `4848` | `:0` | Staff review, matching toggle, safety controls |
| Four Public App Sites | `5101–5104` | `:0` | `ntwrk.party`, `slop.date`, `peon.biz`, `friends.help` routed through `deploy/router.ts` |
| Marketing Command Center | `4949` | `:0` | Attached to shared `MOCK_SERVICES_URL` + shared Postgres (`PgMarketingStore`, `PgNetworkCoreBridge`), 17 registered twin webhooks |
| Observatory (Real Mode) | `4747` | `:0` | Attached to shared Postgres, Staff API, and shared `MOCK_SERVICES_URL` with offline tiles |

### Zero-Egress & Environment Guardrails

- `bootEmulateStack()` refuses to run when `NODE_ENV`, `PLATFORM_ENV`, `MARKETING_ENV`, or `NETWORK_ENV` is `staging` or `production`.
- All live provider keys (`SURPLUS_API_KEY`, `OPENAI_API_KEY`, `BLOOIO_API_KEY`, `TWILIO_AUTH_TOKEN`, `RESEND_API_KEY`, `APOLLO_API_KEY`, `STRIPE_SECRET_KEY`, `TREMENDOUS_API_KEY`, `DUB_API_KEY`, `LUMA_API_KEY`, `CLOUDFLARE_AI_TOKEN`, `GOOGLE_PLACES_API_KEY`, `YELP_API_KEY`, `RENTAHUMAN_API_KEY`, `NETWORK_CHANNEL`, `LIVE_TESTS`) are scrubbed before boot and restored on teardown.
- `installTwinFetch({ mockBaseUrl, strict: true, guardNodeHttp: true })` enforces strict loopback-only egress across both `globalThis.fetch` and raw Node `http`/`https` sockets; any unmapped non-loopback target throws `TwinExternalLeakError`.
- `apps/marketing/src/game-session.ts` and `apps/observatory/src/sources/game.ts` reuse `MOCK_SERVICES_URL` when set instead of spawning duplicate embedded `MockServicesServer` instances.

## 2. Commands

```bash
pnpm run dev:emulate                              # Full local stack on :4999, :8790, :4848, :5101-5104, :4949, :4747
pnpm run platform:dev -- --emulate                # Platform dev entrypoint delegating to bootEmulateStack
pnpm exec vitest run --project e2e tests/e2e/full-local-emulation.e2e.test.ts
pnpm exec vitest run --project qa tests/qa/full-emulate-browser.qa.test.ts
```

## 3. External Citizens Behavioral Archetypes (16)

All seeded citizens live in `packages/mock-services/src/services/citizens.ts` across 5 launch cities (`nyc`, `sf`, `la`, `chicago`, `miami`) with coherent cross-surface identities (LinkedIn, Apollo, Email/Gmail, Phone/Blooio/Twilio, Social, Love, Events, Jobs/Gigs, Dub).

1. `enthusiastic_responder` — Accepts LinkedIn invites, replies positively, clicks Dub links, converts via site OTP join.
2. `skeptical_objector` — Sends data-source / AI / scam skepticism objections (queued for calm factual reply, not positive conversion).
3. `slow_ghoster` — Ignores initial touches (T1–T2) and replies on Day-14 follow-up.
4. `permanent_ignorer` — Never replies (verifies cold follow-up cap and pacing).
5. `hard_stop_optout` — Replies `STOP` / unsubscribes (triggers immediate global suppression fence).
6. `hostile_spam_reporter` — Files spam reports (trips rolling-20 platform circuit breaker and shadowban telemetry).
7. `hard_bounce_invalid` — Invalid work email in Apollo; triggers RFC 3463 `5.x.x` hard bounce and permanent contact suppression.
8. `soft_bounce_then_deliver` — Transient `4.x.x` soft bounce without permanent suppression.
9. `out_of_office_auto` — RFC 3834 OOO auto-reply (including `"I am out of office, reply STOP if urgent"` trap; never triggers false STOP or false positive reply).
10. `underage_minor_13_17` — Permanently suppressed in Marketing, Love, Career, and Exchange; restricted to safe solo / close-age `friends.help` paths in Network.
11. `catfish_sybil_fraud` — VoIP / fraud signals caught by anti-fraud screening.
12. `already_member_or_stopped` — Blocked by cross-surface `contact_fence`.
13. `busy_founder_hiring` — LinkedIn / HN / YC hiring flow into Career work-comms and video meetings.
14. `freelancer_gig_seeker` — Upwork / Craigslist / TaskRabbit / RentAHuman gig flow into Career and Exchange.
15. `venue_owner_event_host` — BD venue pipeline (6-digit Twilio DTMF verification + clickwrap + Luma event hosting).
16. `dating_prospect_connector` — Hinge / Bumble / Tinder external matchmaker flow into `slop.date`.

## 4. Control Plane & UI Surface Coverage

- **Mock Services Control Plane (`packages/mock-services/src/index.ts`):** `GET /__control/citizens`, `GET /__control/citizens/:id`, `POST /__control/citizens`, `POST /__control/citizens/tick`, `POST /__control/citizens/:id/trigger`, `GET /__control/state?service=citizens`.
- **Observatory (`apps/observatory/src/server.ts`, `apps/observatory/web/{store.ts,analytics.tsx}`):** Proxies `/api/mocks/control/citizens*` with staff RBAC and audit logging, adds an `Emulators & Citizens` view inside `AnalyticsWorkspace` when `MOCK_SERVICES_URL` is active in Real mode (in addition to `Game -> Mock HTTP Traffic & Chaos`), and adds a `Citizens` tab inside `MockTrafficPanel` with city/archetype/search filters, expandable cross-surface timeline, `Tick Citizens` / `+24h`, and quick-trigger controls.
- **Marketing (`apps/marketing/src/server.ts`, `apps/marketing/web/{types.ts,api.ts,store.ts,workspaces/FleetOps.tsx,main.tsx}`):** Proxies `/api/emulators/citizens*` and adds a `min-w-0` mobile-safe `Live External Citizens` panel in `FleetOps` with city/archetype filters, `Tick Citizens`, and quick triggers (`Accept LI`, `Reply+`, `Objection`, `STOP`, `OOO`, `Bounce`, `Spam`, `Click Dub`).

## 5. Hand-Written vs Generated Code

- All files in this track (`scripts/lib/emulate-stack.ts`, `scripts/emulate-dev.ts`, `scripts/platform-dev.ts`, `scripts/sites-dev.ts`, `apps/marketing/src/game-session.ts`, `apps/marketing/web/**`, `apps/observatory/src/{server,sources/game}.ts`, `apps/observatory/web/{store.ts,analytics.tsx}`, `tests/e2e/full-local-emulation.e2e.test.ts`, `tests/qa/full-emulate-browser.qa.test.ts`) are hand-written shell, UI, and test files.
- Pure safety, age, and permission rules continue to execute from generated Quint modules under `packages/core/src/generated/`.

## 6. Verification Receipts

All verification checks ran offline against local Postgres `:54339` and the shared loopback Digital Twins server with zero live API keys and zero external network requests.

| Check | Command | Seed / Scope | Result |
|---|---|---|---|
| TypeScript (`typecheck`) | `pnpm run typecheck` | All 9 workspace tasks (`root`, `sites`, `observatory`, `observatory-deploy`, `alchemy`, `marketing`, `@thenetwork/site`, `@thenetwork/ui`, `@thenetwork/design-system`) | **PASS — 9/9 tasks, 0 errors** |
| UI & App Lint (`lint:ui`) | `pnpm run lint:ui` | `packages/ui`, `apps`, `packages/mcp/src/pages` (`--max-warnings 0`) | **PASS — 0 errors, 0 warnings** |
| Marketing Sim (CLI + `marketing:sim`) | `pnpm run marketing:sim` & `node --import tsx apps/marketing/src/cli.ts sim` | Seeds `1..4`, 30d NYC+SF, Storm 13 live External Citizens | **PASS — 19/19 (`marketing:sim`, 4.1s) & 20/20 blocking gates (`cli.ts sim`, `digest=c15214cb5b2410ee`, Storm 13 `archetypes=13, converted=1, violations=0`)** |
| Full-App World Sim (`sim-full --quick`) | `node --import tsx scripts/sim-full.ts --quick` | Seed `1`, 14d, 148 seeded citizens, 16/16 archetypes, 6 chaos waves, 9 teen gates | **PASS — 34/34 blocking gates (`digest=4130edd247d389ce`, `converted=13`, `synced=true`, `0` safety/leak/egress/teen violations)** |
| Full-App World Sim E2E | `pnpm exec vitest run --project e2e tests/e2e/full-app-world-sim.e2e.test.ts` | Seed `7`, real Postgres + Digital Twins | **PASS — 1/1 test (28.94s)** |
| Full-Stack Local Emulation E2E | `pnpm exec vitest run --project e2e tests/e2e/full-local-emulation.e2e.test.ts` | Seed `7`, 16 behavioral archetypes, 5 cities, single shared `MockServicesServer` | **PASS — 3/3 tests (9.36s)** |
| Full Story-Driven Browser QA (`test:qa`) | `pnpm run test:qa` | All 9 QA files incl. `tests/qa/full-emulate-browser.qa.test.ts` (`1440×900` & `390×844`, strict offline firewall) | **PASS — 9/9 files, 31/31 tests (129.25s; 0 external requests, 0 console/HTTP errors, 0px overflow)** |
| Marketing Integration Suite (`marketing:test`) | `pnpm run marketing:test` | All 30 files under `apps/marketing/test/` incl. `external-citizens-e2e`, `marketing.integration`, `e2e-marketing-ui` | **PASS — 30/30 files, 395 passed, 1 skipped, 0 failed** |
| Mock Services, Sim & Observatory Suites | `pnpm exec vitest run packages/mock-services/test/ packages/sim/test/{external-citizens,unified-sim}.test.ts apps/observatory/test/{emulate-control-plane.integration,staff}.test.ts` | 8 mock-services files + 2 sim files + 2 Observatory files | **PASS — 12/12 files, 115/115 tests** |
| Emulator Manifest & Audit | `pnpm run spec:emulate refresh-hashes && pnpm run spec:emulate audit --json && pnpm run spec:emulate status` | `emulators/manifest.json` | **PASS — 63/63 entries, 0 stale, `audit.ok=true`, `uncovered=[]`** |
| Spec, Quint, Eliza Pin, Mirror & Design | `pnpm run spec:check-generated && pnpm run quint:check marketing_campaign && pnpm run eliza:pin && pnpm run check:mirror && pnpm run design:check && cmp -s AGENTS.md CLAUDE.md` | Full spec/pin/contract parity | **PASS — all 6 checks green** |
| Determinism Invariant Check | `grep -rnE '\bDate\.now\s*\(\|\bMath\.random\s*\(\|new Date\(\s*\)'` across all Track 1–4 files | Clock + seeded Rng only | **PASS — 0 violations** |
