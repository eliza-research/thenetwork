# Report #2: Post-Wave-2 Cross-Audit and Wave 3 Fill Plan

Date: 2026-12-05
Branch: `feat/gtm-growth-oon-100`
Baseline Report: `docs/results/2026-12-05-gtm-growth-oon-gap-report-v1.md`
Sources: Cross-Audit A (`#448`, Marketing Engine, Web UI, Bridge) and Cross-Audit B (`#449`, Network Growth, OON Matching, Emulation, Security, QA)

## 1. Integrated Check Results After Wave 2

| Check | Result | Measured Output |
|---|---|---|
| `pnpm run security` | PASS | 12/12 files, 371/371 tests passed (146.7s; includes `0128_growth_oon_bridge.sql` RLS) |
| `pnpm run test:qa` | PASS | 8/8 files, 30/30 tests passed (36.8s) |
| `pnpm run marketing:sim` | PASS | 19/19 blocking gates, 3/3 tracked gates, `K=0.381`, `maxSpend=$9886.55`, Storms 11 and 12 green |
| `node --import tsx scripts/sim-full.ts --quick` | PASS | 22/22 blocking gates, `TTFV=0.033h`, OON conversion 50%, `K=0.30`, OON decay `100% -> 9%`, 0 leaks/teen/egress |
| `node --import tsx scripts/sim-full-app.ts --days 7 --seed 1` | PASS | 0 invariants, 0 teen violations, 0 canary leaks, 0 external egress |
| `pnpm run spec:emulate audit --json` & `status` | PASS | `ok: true`, 63/63 manifest entries, 0 uncovered, 0 stale, 0 missing files |
| `pnpm run spec:check-generated` | PASS | 290 generated TypeScript and VibeLang artifacts verified |
| `pnpm run quint:check marketing_campaign` | PASS | 1 model, 0 failures, 18 jobs |
| `pnpm run db:migrate` | PASS | Migration `0128_growth_oon_bridge` applied cleanly on `:54339` |
| `tsc --noEmit` (all 8 tsconfigs) | PASS | 8/8 clean (`.`, `sites`, `observatory`, `observatory/deploy`, `alchemy`, `marketing`, `site`, `packages/ui`) |
| `eliza:pin`, `check:mirror`, `design:check`, `plugins/build.ts --check` | PASS | 4/4 clean |
| `Clock` and `Rng` audit | PASS | 0 `Date.now()`, bare `new Date()`, or `Math.random()` violations in modified source files |
| `pnpm run marketing:test` (all 28 files) | FAIL | 22/28 files passed, 371/384 tests passed, 12 failed across 6 root causes |
| `pnpm run lint:ui` (`eslint --max-warnings 0`) | FAIL | 4 errors, 0 warnings (`sim.ts:334,363,1592`, `emulate-standalone-and-flows.integration.test.ts:1174`) |
| `pnpm run check` | FAIL | 1 trace failure: `test/drivers/soloConciergeJourney.ts` (all models, proofs, and other traces passed) |

## 2. Submodule Score Progression (Wave 1 -> Wave 2)

| Submodule / Surface | Wave 1 | Wave 2 | Primary Wave 2 Gains and Remaining Gaps |
|---|---:|---:|---|
| `apps/marketing/src/desire-lanes.ts` | 82% | **100%** | Fixed `yc`/`nyc` and `vc`/`service` collisions; added 6 core taxonomy lanes and `classifyDesireAndSide`. |
| `apps/marketing/src/bandit.ts` | 78% | **100%** | Reconciled canonical tracks, unified track-to-lane map, fixed T2 exposure double-count, exported `resolveBanditArmForChannel`. |
| `apps/marketing/src/agent-lifecycle.ts` | 73% | **100%** | Enforced VIP FSM on `triage_vip`, injected real idle entities, added `draft_bd_pitch` and `draft_playbook_reply`. |
| `apps/marketing/src/daemon.ts` | 74% | **100%** | Added persisted 6h/5-obs bandit cadence, campaign-scoped stop stats, and fiat/discovery/BD-audit hooks. |
| `packages/db/migrations/0128_growth_oon_bridge.sql` | 50% | **100%** | Added persisted fallback sessions, `contact_hash` indexes, and Peon-only referral firewall with RLS. |
| `apps/marketing/src/city-launch-engine.ts` | 66% | **98%** | Persisted `desireLane` on all 5 seeded entity types; one stale E2E count expectation (`10 -> 13`). |
| `apps/marketing/src/network-bridge.ts` + `analytics-bridge.ts` | 74% | **98%** | Wired `supply_deficit_k5`, BD venue sync, hosted event sync, and dogfood Peon/Exchange helpers. |
| `apps/marketing/src/store.ts` | 84% | **98%** | Full Memory and PG parity for `w9Verified`, `sponsored`, `auditDueAt`, `discovered_leads`, `desire_lanes`; needs read route in `server.ts`. |
| `apps/marketing/src/intake-bridge.ts` | 81% | **96%** | Added dual `SKILL.md` onboarding, Luma RSVP warm capture, and `promoteAndDeliverCandidate`; wire delivery flag in `server.ts`. |
| `apps/marketing/src/sim.ts` | 76% | **96%** | Added `$10k/mo` cap, viral `K=0.381`, Storms 11 and 12; 3 ESLint errors to clear. |
| `packages/mock-services` + `test/twins` + `emulators/manifest.json` | 65% | **96%** | 63/63 manifest entries, Upwork and YC twins, 5-city seeds, 17 rewrites; 4 routes missing in `test/twins/services/external-recs.ts`. |
| `packages/network/src/{network,copy}.ts` (Viral Growth) | 40% | **96%** | Production `invitesWork`, 2-step vouch handoff, and adult-only `+1 Bring a Friend` live. |
| `apps/marketing/src/bd-engine.ts` | 77% | **95%** | RentAHuman v2 Day-14 audit scheduling and Bring-a-Friend QR batch plans; expose HTTP route. |
| `packages/platform/src/external-recs/*` (4 Verticals OON) | 60% | **95%** | All 5 new career/gig/cofounder/talent providers and strict singles event filter live; remove duplicate `CraigslistProvider` in `fallback.ts`. |
| `apps/marketing/src/platform-playbooks.ts` | 76% | **94%** | Added 5 platforms, `offerContext`, channel-scoped health, fail-closed transport; sync doc table and cross-origin test `#19`. |
| `apps/marketing/src/crowdsourcing.ts` | 78% | **94%** | Closed W-9 bypass, added reverse-classifieds, self-dogfooding, and ambassador packets; update 2 legacy W-9 tests and add HTTP hooks. |
| `apps/marketing/src/video-factory.ts` + `adapters/social.ts` | 72% | **94%** | Added `youtube_shorts`, `sponsored` flag, and retention-to-bandit feedback; gate FTC check in `server.ts` on `sponsored !== false`. |
| `apps/marketing/src/discovery.ts` | 68% | **92%** | Added intent signals, HN hiring parser, deficit steering, VIP dedupe, and weekly drop; keep PPS blending upward-only and scope Reddit dedupe key. |
| `apps/marketing/src/vip-engine.ts` | 79% | **92%** | Wired `k >= 5` deficits; resolve 5 `/api/vips/:id/send` response/status regressions in `server.ts`. |
| `packages/network/service/{exchange-store,service}.ts` | 70% | **88%** | Remove silent `drafts[0]` fallback on bad publish target; persist ISO wakeup recheck triggers. |
| `packages/network/src/{extract,classify,network}.ts` | 55% | **86%** | Replace 22 `desireById.get` calls with `allDesireById.get` and consume `eventAsk`, `targetCity`, `redLines`, `work`, `exchange`, `datingGoal`. |
| `apps/marketing/src/server.ts` | 75% | **84%** | Fix VIP send regressions, organic video FTC gate, and wire the 6 remaining Wave 2 helper endpoints. |
| `packages/network/service/solo-concierge.ts` | 68% | **82%** | Restore `city === "nyc" ? []` in `soloVenueFallbacks` for `pnpm run check`; handle non-launch `targetCity`. |
| `apps/marketing/web/**` (Marketing Web UI) | 85% | **78%** | Wire Wave 2 endpoints (`supply-deficits`, `w9`, `sync-venue`, `dogfood/*`, `discovery/leads`, `weekly-drop`, `bring-a-friend`, `sponsored`) into `web/api.ts`, `web/store.ts`, and workspaces. |

## 3. All 18 Remaining Gaps Closed in Wave 3 Fill

### From Cross-Audit A (`#448` — 10 Gaps)
1. **VIP `/api/vips/:id/send` regressions (5 tests):** `apps/marketing/src/server.ts:6742-6835` — restore SMTP `mode: "draft"` (`200`), classify `stop`/`contact_fence`/`banned`/`quiet_hours` as `403` + `blocked: true`, preserve `200` + `blocked_policy` (`receipt.authorized: false`) on pre-dispatch refusal, and set `status: "invited"` on dry-run send (Wave 3 Fill 2).
2. **ESLint `lint:ui` errors (4 errors):** `apps/marketing/src/sim.ts:334,363,1592` (Wave 3 Fill 4) and `apps/marketing/test/emulate-standalone-and-flows.integration.test.ts:1174` (Wave 3 Fill 2).
3. **`discovery.ts` PPS score floor & Reddit dedupe (`LT-MKT-23`, `LT-MKT-15`):** `apps/marketing/src/discovery.ts` — keep deficit PPS blending upward-only (`Math.max(lead.score, blendedScore)`) and scope Reddit dedupe keys by subreddit + post ID (Wave 3 Fill 1).
4. **Legacy W-9 tests (`payout-antifraud-gate.test.ts:185`, `marketing.integration.test.ts:2000`):** Update tests to assert W-9 blocks above `$500/yr` without `w9Verified`/`hasW9: true` and pays after W-9 verification (Wave 3 Fill 1).
5. **Playbook doc parity (`docs/marketing/APOLLO-AND-OUTREACH-PLAYBOOK.md`):** Add `instagram`, `tiktok`, `discord`, `hn`, and `github` rows matching `PLATFORM_PLAYBOOKS` (Wave 3 Fill 1).
6. **Cross-origin `/api/playbooks/dispatch` (`audit-marketing-budget-security.test.ts:796`):** Update test `#19` to assert fail-closed `403` and `driverCalls === 0` (Wave 3 Fill 1).
7. **Stale E2E desire-lane count (`e2e-marketing-ui.integration.test.ts:514`):** Update expected `soulmate_dating.verifiedOutcomes` from `10` to `13` (Wave 3 Fill 1).
8. **Organic video FTC gate (`apps/marketing/src/server.ts:7481,7666`):** Gate `ftcDisclosed` requirement on `asset.sponsored !== false` (Wave 3 Fill 2).
9. **Unwired Wave 2 endpoints (`apps/marketing/src/server.ts`):** Expose `GET /api/discovery/leads`, `GET /api/discovery/weekly-drop`, `POST /api/qr-batches/bring-a-friend`, `POST /api/ambassadors/packet`, optional `deliver: true` in `POST /api/intake/:id/promote`, and optional reverse-classifieds candidate proposal in `POST /api/proofs` (Wave 3 Fill 2).
10. **Marketing Web UI wiring (`apps/marketing/web/**`):** Wire API methods and compact mobile-safe controls for supply deficits, W-9 verification, BD venue sync and `auditDueAt`, dogfooding controls, discovered leads + weekly drop, Bring-a-Friend QR batch, and `sponsored` toggle (Wave 3 Fill 1).

### From Cross-Audit B (`#449` — 8 Gaps)
11. **`pnpm run check` trace regression (`packages/network/service/solo-concierge.ts:254`):** Restore `city === "nyc" ? [] : seedVenuesForCity(city)` so `test/drivers/soloConciergeJourney.ts` passes (Wave 3 Fill 3).
12. **Extended desire runtime crash (`packages/network/src/network.ts`):** Replace all 22 `desireById.get(...)` calls with `allDesireById.get(...)` and null guard (Wave 3 Fill 3).
13. **Silent `drafts[0]` publish fallback (`packages/network/service/service.ts:4703-4712`):** Return explicit `ambiguous` or `not_found` reply on bad index/query (Wave 3 Fill 2).
14. **Duplicate `CraigslistProvider` (`packages/network/service/fallback.ts:56-57`):** Remove duplicate registration and keep `LocalExchangeDeepLinkProvider` (Wave 3 Fill 2).
15. **Unconsumed `Understood` fields (`packages/network/src/network.ts:1872-1887,3216-3223`):** Consume `eventAsk`, `targetCity`, `redLines`, `work`, `exchange`, and `datingGoal` (Wave 3 Fill 3).
16. **Non-launch `targetCity` in solo concierge (`packages/network/service/solo-concierge.ts:107-240`):** Return a clean non-launch city reply listing the 5 live cities without echoing untrusted text (Wave 3 Fill 3).
17. **Discarded ISO wakeups (`packages/network/service/service.ts:4720,4740`, `exchange-store.ts:1012`):** Persist/enqueue `recheckDue` ISO wakeup triggers so subsequent ticks act on them (Wave 3 Fill 2).
18. **`test/twins` route parity (`test/twins/services/external-recs.ts`, `emulators/manifest.json`):** Add deterministic handlers for RentAHuman, Upwork, YC, and GitHub talent plus hash refresh (Wave 3 Fill 4).

## 4. External Credential Boundary

Live `pnpm run spec:emulate capture && verify` against external vendor APIs remains intentionally offline and requires real vendor credentials. All 63 manifest entries pass `spec:emulate audit` (`0 stale`, `0 uncovered`, `0 missingFiles`).
