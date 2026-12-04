# 2026-12-04: Vibestack 0.3.4 Emulate, Observatory, Marketing Offline Flow, Prompt Safety, and QA Verification

## Scope and authorship

This document records the changes and verification results for the standalone offline emulation, fault armory, prompt and copy safety, and real-browser QA pass across `apps/observatory`, `apps/marketing`, `packages/mock-services`, `packages/core`, `packages/platform`, `packages/sim`, `emulators/manifest.json`, `scripts/vibestack*.ts`, and `tests/`.

- **Hand-written changes:** All application server code, web UI code, mock service twins, manifest entries, wrapper scripts, and test files in this change set are hand-written.
- **Generated artifacts:** No `spec/*.md` files or generated outputs in `packages/core/src/generated/` or `packages/core/src/vibe/` changed. `pnpm run spec:check-generated` verified all 290 generated artifacts.
- **Base commit:** `139ebd535` (rebased onto `origin/develop` `ff4451957`).

## Summary of changes

### 1. Shared mock services, manifest, and Vibestack 0.3.4 wrappers

- **`emulators/manifest.json`:** Removed duplicate entries (69 to 60 canonical entries), added `openstreetmap` for Observatory map tiles, added `events.ts` to `partiful` and `ops.ts` to `webhooks-sink`, and refreshed all contract hashes.
- **`packages/mock-services/`:**
  - Added service-group alias expansion (`social`, `email`, `ads`) across `ChaosEngine`, `TrafficLog`, SSE traffic streams, and `/__control/fault`.
  - Added an RS256 Cloudflare Access JWKS twin (`GET /cf-access/cdn-cgi/access/certs`, `POST /_mock/cf-access/mint`, `POST /_mock/cf-access/rotate`) with 2048-bit RSA keypairs, self-signed PEM certificates, key rotation, and forgery support.
  - Upgraded `/discovery/nyc-parks` and `/municipal/:city.json` to emit full Socrata rows with `America/New_York` civil timestamps for `packages/platform/src/external-recs/municipal.ts`.
  - Added `/webhooks-sink/*` routes and state inspection (`/_mock/state/webhooks_sink`).
  - Updated `twin-fetch.ts` for international Eventbrite domains, exported `installTwinFetch()` and `buildMockServicesEnv()`, and added `devMockServicesBaseUrl()` in `packages/core/src/dev-loopback.ts`.
  - Expanded `packages/mock-services/test/emulate-parity.test.ts` with 47+ `verifyEmulatorParity` contract checks, manifest invariants, RS256 JWKS tests, municipal Socrata tests, and alias expansion tests (38/38 mock-services tests pass).
- **`scripts/vibestack*.ts`:** Wired `pnpm run spec:qa` to `scripts/vibestack-qa.ts` with `defaultBranch: "develop"` (356/356 stories mapped). Extended `scripts/vibestack-emulate.ts` to scan `apps/observatory/web`, `apps/marketing/web`, and extended webhook/cert/MCP/GraphQL environment variables (`781` files scanned, `56/56` covered, `0` uncovered).

### 2. Observatory offline emulation, control plane, and Real-mode fixes

- **Emulate control plane API and Fault Armory UI (`apps/observatory/`):**
  - Started `mockServer` at boot in `GameSource.init()` and exposed `GET /api/mocks/manifest`, `GET /api/mocks/control/requests`, `GET /api/mocks/control/state`, `GET|POST|DELETE /api/mocks/control/fault`, and `POST /api/mocks/control/reset`.
  - Enabled `/api/mocks/*` in Real mode strictly when `PLATFORM_ENV=dev` and `MOCK_SERVICES_URL` targets loopback; rejected non-dev and remote URLs with HTTP `403 real_only`.
  - Upgraded `MockTrafficPanel` (`apps/observatory/web/analytics.tsx`) into the interactive Emulate Control Plane and Fault Armory UI with manifest health KPIs, filterable 60-entry manifest table, fault injection (`429`/`500`/`503`/`delayMs`/`stall`), redacted request payload inspector, and twin state viewer.
- **100% offline LLM and map tiles:**
  - Wired `DualResponseEngine` in `GameSource` and `packages/sim/src/unifiedWorld.ts` to local `/llm/surplus/v1` (with `/llm/openai/v1` fallback and seeded RNG) unless `OBSERVATORY_LIVE_LLM=1`.
  - Added `GET /api/tiles/:z/:x/:y.svg` serving local vector grid SVG tiles (`image/svg+xml`) and pointed `apps/observatory/web/map.ts` to `/api/tiles/{z}/{x}/{y}.svg` with zero `tile.openstreetmap.org` requests.
- **Security, state, and performance fixes:**
  - Fixed Game Reset drawer (`web/drawer.tsx`) to send `judge: "stand-in" | "hold-every-item"` instead of a boolean, with `400 invalid_judge` server validation.
  - Enforced `scopeAnalyticsSqlToApp()` in `RealSource.analyticsSql()`.
  - Persisted and surfaced latest `teen_intros_switch` state in `RealSource.loadNetwork()` and `RealSource.config()`.
  - Fixed Real-mode WebSocket boot `409 Conflict` race (`web/main.tsx`, `web/store.ts`) so `connect()` runs after `/api/mode` resolves.
  - Added throttled analytics refreshes, `AbortController` cleanup, `DEDUPED_READS` for analytics and mock reads, O(1) `memberById` map lookup in `src/analytics.ts`, and guarded `JSON.parse` on WebSocket messages.

### 3. Marketing standalone emulate mode, control plane, flows, and performance

- **Standalone `MARKETING_EMULATE=1` / `pnpm run marketing:dev` (`apps/marketing/`):**
  - `createMarketingServer({ emulate: true })` boots an embedded `startMockServices()` instance, installs strict `createTwinFetch({ strict: true })`, wires `createEmulatedFiatDestinations()` and `createEmulatedFiatPayoutTransport()`, shares one mock server with `MarketingGameSession`, and registers webhooks for all 16 services.
  - Routed `DeviceBridge` scan, host battery, diagnostics, and Android ADB actions (including `403 challenge_required` to `needs_takeover`) through `${wdaBaseUrl}/adb/*` with zero local subprocess spawns.
  - Enabled Meetup discovery in mock mode, defaulted local Gmail adapter to `${mockBase}/gmail`, and wired TwiML `<Gather>` callbacks on voice calls.
- **Control plane API and Fleet & Ops UI:**
  - Added `/api/emulators/{manifest,status,requests,state,fault,reset}` and `/api/emulators/simulate/{webhook,gmail-inject,dtmf,social-inbound,llm-script,device-telemetry,clock}` (403-gated in deployed environments).
  - Added 60-service Manifest Coverage table, Fault Injection Armory (reading `/__control/fault` `armed` entries), Inbound Webhook & Event Simulators, and Live Twin Request Inspector (`service` + colored numeric HTTP `status` + `latencyMs`) in `FleetOps.tsx`.
  - Fixed mobile `390x844` horizontal overflow in `apps/marketing/web/main.tsx`.
- **Flow, security, and DB/analytics fixes:**
  - Added browser HTML content negotiation on `GET`/`POST /api/unsubscribe` and suppression persistence across reloads.
  - Fixed Twilio/Blooio/Social webhook underage detection (`detectUnderageText().isMinor`), bandit STOP increments, missing social handle guard, email reply reconciliation, Tremendous failure/refund reconciliation, RentAHuman `kit_shipped -> audited` reconciliation, atomic `/api/webhooks/beacon` pre-validation, BD kit RentAHuman fee calculation, dry-run outreach status, and monotonic `ledgerSeq` in `adapters/apollo.ts`.
  - Added Pass 5 indexes (`apps/marketing/db/schema.sql`), single-UNION `hasKnownContactEmails`, batched `updateBanditArmsBatch`, CTE-based desire-lane and city-readiness aggregates, singleflight `buildEngine` caching, and event-typed SSE refreshes.

### 4. Marketing prompt, copy, safety, and zero-token router overhaul

- Exported `extractVipSalutation`, `SLOP_CASH_FORBIDDEN_RE`, `currencySymbolFor`, and `formatMoney` in `apps/marketing/src/constants.ts`.
- Added shared static `MARKETING_SHARED_SYSTEM_PREFIX` for KV-cache reuse across all 5 canonical agents, defanged `<system>` tags in CLI stdin payloads, enforced `slop.cash` and cold-touch URL/domain blocks in `checkModelDraft`, and routed emulated LLM turns to `/llm/{surplus,openai}/v1` with zero real API keys.
- Cleaned all 28 VIP archetypes, added hook-aware openers, brand-scoped unsubscribe tokens, and single CAN-SPAM footer deduplication (`stripTrailingSimpleStopLine`).
- Upgraded BD venue pitches (`buildBdVenuePitch`), GBP/multi-currency clickwrap contracts, and kit shipment / Day-14 mystery audit payloads (`qrBatch.batchCode`, single 18% RentAHuman fee).
- Enforced Triple-FTC disclosure fields and `slop.cash`/minor checks in `video-factory.ts`, single-brand Craigslist framing and `preApproveDecision` persistence in `crowdsourcing.ts`, Bumble BFF role disclosure in `platform-playbooks.ts`, and 4 new zero-token routes (`underage_guard`, `social_objection`, `desire_lane_classify`, `compliance_lint`) in `llm-cache.ts`.

### 5. Real-browser offline QA and firewall verification

- Added reusable `installOfflineFirewall(context)` (`tests/qa/offline-firewall.ts`, re-exported by `tests/qa/qa-helpers.ts` and `tests/e2e/qa/helpers.ts`) to abort and fail on any non-loopback request.
- Removed `.cache/qa/receipts.json` mutation from `tests/qa/marketing-stories.qa.test.ts` and removed the hardcoded screenshot path default from `tests/qa/qa-helpers.ts`.
- Removed permissive 404/503 masking from `tests/e2e/qa/observatory-console.qa.test.ts`.
- Upgraded `tests/qa/observatory-live.qa.test.ts` for offline Game mode (local SVG tiles, offline LLM/hybrid ticks, Fault Armory, chaos group aliases, Game Reset string `judge`) and offline Real mode (isolated Postgres `:54339` DB + RS256 CF Access JWKS + `viewer`/`ops`/`admin` RBAC + `scopeAnalyticsSqlToApp` + `teenIntrosStopped`).
- Upgraded `tests/qa/marketing-stories.qa.test.ts` for standalone `MARKETING_EMULATE=1` with all 14 external API keys cleared, interactive clicks across all 5 workspaces (`1440x900` light/dark + `390x844` mobile), Outreach and Field & Trust sub-tabs, Fleet & Ops 60-service Manifest + Fault Armory + Inbound Simulators + Reset recovery, and real browser HTML `/api/unsubscribe`.

## Verification matrix

All runs executed locally with deterministic seeds (`marketing:sim` `seed1=e0c9bd9f4b9fe2c1`, Observatory Game `seed=2`, Observatory Real `seed=6`/`23`, Marketing emulate `seed=11`). No live external API keys or network egress were used.

| Check | Command | Sample / Scope | Result |
|---|---|---|---|
| Typecheck | `pnpm run typecheck` | Full monorepo (`root`, `sites`, `observatory`, `deploy`, `ui`, `site`, `marketing`) | PASS (0 errors) |
| UI lint & design | `pnpm run lint:ui && pnpm run design:check` | Shared design system + UI + web apps | PASS (0 errors, 0 warnings) |
| Eliza pin & mirror | `pnpm run eliza:pin && pnpm run check:mirror` | Eliza v4 `6c7bd66eb9b9` wire parity | PASS |
| Spec generated check | `pnpm run spec:check-generated` | 290 generated TS/VibeLang files | PASS |
| Vibestack compiler | `pnpm run check` | `model: 204`, `always: 204`, `sometimes: 637`, `replay: 204`, `proof: 204`, `traces: 16` | PASS (0 technical failures; 33 human `review` sign-offs unchanged) |
| Marketing Quint | `pnpm run quint:check marketing_campaign` | 18 jobs, 16 witnesses | PASS (0 failures) |
| Plugins & Python | `node --import tsx plugins/build.ts --check && python3 -m py_compile apps/marketing/src/adapters/gmail-draft.py` | Plugin snapshots + Gmail draft driver | PASS |
| Shared UI tests | `pnpm run ui:test` | 2 files | PASS (865/865) |
| Emulate audit & status | `pnpm run spec:emulate audit --json && pnpm run spec:emulate status` | 781 files scanned, 60 manifest entries | PASS (56/56 covered, 0 uncovered, 0 stale, 0 missing) |
| QA plan & status | `pnpm run spec:qa status --summary --json && pnpm run spec:qa plan --summary --json` | `defaultBranch: "develop"` | PASS (356/356 stories mapped) |
| Marketing sim | `pnpm run marketing:sim` | 15 blocking gates (`seed1=e0c9bd9f4b9fe2c1`, CPA `$6.16` vs `$9.54` uniform `+35.45%`) | PASS (15/15 blocking, 0 tracked off target) |
| Marketing tests | `pnpm run marketing:test` | 25 files (incl. `emulate-standalone-and-flows.integration.test.ts` 7/7, `prompts-and-copy.test.ts` 9/9) | PASS (314 passed, 1 skipped, 0 failed) |
| Security suite | `pnpm run security` | 12 files (local Dev Postgres `:54339`) | PASS (363/363) |
| Mock/Core/Sim/Observatory tests | `vitest run packages/mock-services/test/ packages/core/test/{pacing-compliance,pass3-llm-and-scripts}.test.ts packages/sim/test/unified-sim.test.ts apps/observatory/test/` | 113 files | PASS (113/113 files, 0 failures) |
| Offline browser QA | `pnpm run test:qa` + `tests/e2e/qa/observatory-console.qa.test.ts` | 8 files (`tests/qa/**` 7 files + `observatory-console.qa.test.ts`) | PASS (28/28 tests, 0 external requests, 0 console/page/HTTP errors) |
