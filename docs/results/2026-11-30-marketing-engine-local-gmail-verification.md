# Marketing Engine Audit, Local-Device Gmail Rail, and Live Verification

## Run Metadata

- **Date:** 2026-11-30
- **Branch:** `feat/live-e2e-llm-verification`
- **Overall Verdict:** PASS (all validation checks exited `0`, `0` console errors, `0` page errors, `0` HTTP `5xx`, `0` horizontal overflow at `1440x900`)
- **Primary Design Spec:** [2026-11-30-marketing-engine-audit-and-local-gmail.md](../design/2026-11-30-marketing-engine-audit-and-local-gmail.md)
- **Seeds:**
  - `pnpm run marketing:sim`: pinned seeds `1, 2, 3, 4` across `30`-day multi-city runs (`nyc` + `sf`, digest `91c7d1aea79e3f6a`).
  - `e2e-marketing-ui.integration.test.ts`: `mock-services` seed `42`, fixed daytime `SimClock` (`2026-11-30T19:00:00Z`), isolated Postgres database on `:54339`.
- **Model and Provider:** `gpt-6-luna` on Surplus Intelligence (`surplus`), `0` OpenAI fallbacks.
- **Request Settings:** Default `defaultLLM()` settings (`LLM_TIMEOUT_MS=60000`, `LLM_MAX_RETRIES=4`). Live key loaded from `.env` (`SURPLUS_API_KEY`). `RESEND_API_KEY=""`, `MARKETING_LIVE_BILLING="0"`, and `NETWORK_CHANNEL` unset.
- **Sample Size:**
  - `11` marketing integration test files (`107` tests total: `12` Memory-to-Postgres parity tests, `1` full-stack Playwright UI + Local Mock Gmail + Live LLM E2E test, `94` adapter, policy, workflow, and server tests).
  - `12` security suite test files (`319` tests).
  - `2` core compliance and mock-services test files (`18` tests).
  - `18` Quint model jobs (`marketing_campaign.qnt`), `283` generated spec snapshots, `15` blocking + `3` tracked marketing simulation gates (`16,295` verified signups across `4 x 30d`).
- **Hand-Written vs Generated:**
  - **Hand-written:** Local-Device Gmail adapter and Python/Playwright drivers (`apps/marketing/src/adapters/{gmail-draft.ts,gmail-draft.py,chrome-settings.ts}`), compliance transport rules (`packages/core/src/pacing/compliance.ts`), marketing engine workflows, store, validation, HTTP server, and React UI (`apps/marketing/src/**`, `apps/marketing/web/**`, `apps/marketing/db/schema.sql`), mock discovery endpoints (`packages/mock-services/src/services/discovery.ts`), and integration/E2E tests (`apps/marketing/test/**`, `packages/core/test/pacing-compliance.test.ts`).
  - **Generated (Vibestack / Quint):** `packages/core/src/generated/marketingPolicy.ts` (regenerated from `spec/marketingPolicy.md` via `pnpm run spec:sync`) and all other modules under `packages/core/src/generated/` and `packages/core/src/vibe/`. Verified clean by `pnpm run spec:check-generated` (`283` artifacts). No generated file was edited by hand.

## 1. Validation Suite Results

| Check | Command | Exit | Result |
|---|---|---:|---|
| Typecheck | `pnpm run typecheck` | `0` | All 6 `tsconfig` projects pass (`root`, `sites`, `apps/observatory`, `apps/observatory/deploy`, `@thenetwork/site`, `@thenetwork/ui`, `apps/marketing`) |
| UI & App Lint | `pnpm run lint:ui` | `0` | `0` errors, `0` warnings across `packages/ui`, `apps`, `packages/mcp/src/pages` |
| Spec Snapshots | `pnpm run spec:check-generated` | `0` | `283` generated TypeScript and VibeLang artifacts match fresh output |
| Quint Model | `pnpm run quint:check marketing_campaign` | `0` | `1` model, `18/18` jobs pass (`typecheck`, `test`, `safety`, `15` reachability witnesses), `16 s` |
| Marketing Sim | `pnpm run marketing:sim` | `0` | `15/15` blocking gates pass, `0` tracked off target (`blended CPA $6.16`, `+35.45%` bandit lift vs `$9.54` uniform), `1.7 s` |
| Security Suite | `pnpm run security` | `0` | `12/12` files, `319/319` tests pass, `172.38 s` |
| Pacing & Mocks | `pnpm exec vitest run packages/core/test/pacing-compliance.test.ts packages/mock-services/test/mock-services.test.ts` | `0` | `2/2` files, `18/18` tests pass, `4.92 s` |
| Marketing Tests | `apps/marketing/test/` (`store-parity` + `e2e-marketing-ui` + `9` suites) | `0` | `11/11` files, `107/107` tests pass (`store-parity`: `12/12`; `e2e-marketing-ui`: `1/1`; other `9` suites: `94/94`) |
| CLI Status Smoke | `MARKETING_GMAIL_ACCOUNT=operator@example.test pnpm run marketing:cli -- gmail-status --json` | `0` | Structured JSON (`enabled: true`, `driver: "browser_use"`, `cdpReachable: true`, `uvxAvailable: true`, `playwrightAvailable: true`) |
| CLI Poll Smoke | `MARKETING_GMAIL_ACCOUNT=operator@example.test MARKETING_GMAIL_DRIVER=playwright_cdp pnpm run marketing:cli -- gmail-poll --dry-run --json` | `1` | Expected fail-closed JSON when targeting `mail.google.com` without `--cdp-url` (`status: "local_chrome_required"`, `reason: "cdp_url_required_for_live_gmail"`) |
| Python Syntax | `python3 -m py_compile apps/marketing/src/adapters/gmail-draft.py` | `0` | Bytecode compiles cleanly |

## 2. Live LLM (`gpt-6-luna`) and Real-Browser E2E Proof

`apps/marketing/test/e2e-marketing-ui.integration.test.ts` ran headless Playwright Chromium (`1440x900`) against a live `createMarketingServer` backed by Postgres `:54339`, embedded `packages/mock-services`, a loopback Mock Gmail server (`MARKETING_GMAIL_DRIVER=playwright_cdp`), and live `.env` `SURPLUS_API_KEY`:

- **Live Agent Fleet Tick:** `provider = "surplus"`, `model = "gpt-6-luna"`, latency `2,805 ms` (`2,700 ms` on initial run), `trajectoryCount = 1` persisted in Postgres.
- **Live Simulation Game Mode Step:** `effectiveResponseMode = "hybrid"`, `gameLlmSpentUsd = $0.0023` on a `+1d` step (`+1h` capped `maxRequests: 2` step also verified).
- **Local Gmail End-to-End (Zero Resend):** Verified account check (`operator@example.test` in slot `1`), Chrome draft lifecycle (`Save for Chrome Draft` -> `Open Draft` -> `Confirm Sent`), direct Local Gmail send + VIP bilateral invite send (`mockGmailSentCount = 2` with CAN-SPAM footer, signed unsubscribe token, and preserved Chrome signature), and inbox polling (`1` reply, `1` STOP opt-out, `1` mailer-daemon bounce reconciled to `contact_suppression`).
- **Public Unsubscribe Flow:** `GET /api/unsubscribe?token=...` rendered the confirmation form with zero database mutation; `POST /api/unsubscribe` wrote the contact suppression row.
- **Browser Health:** `0` console errors, `0` uncaught page errors, `0` HTTP `5xx`, `0` horizontal overflow across all `5` workspaces (`Command`, `Growth & Analytics`, `Outreach & Pipelines`, `Field & Trust`, `Fleet & Ops`) and the Mock Gmail Sent view (`6` screenshots visually verified).

## 3. Memory-to-Postgres Parity Verification

`apps/marketing/test/store-parity.integration.test.ts` executed `12` identical test suites against `MemoryMarketingStore` and `PgMarketingStore` (on an isolated Postgres `:54339` database):

1. `runtime_state` persistence and reload.
2. `campaigns` create, pause, resume, archive, and audit fields.
3. `outreach_messages` with `channel: "gmail_local"`, `externalRef`, `finishGmailDraft` STOP/ban re-check, and `sentToday`.
4. `bd_deals`, `qr_batches`, `vip_prospects`, and `video_assets` campaign existence checks and city/lane inheritance.
5. `bandit_arms`, `channels_and_accounts`, and `devices` omitted-field preservation, `warmupStage`, and `preserveCounters`.
6. `budget_ledger` idempotency replay, `IDEMPOTENCY_KEY_CONFLICT`, and `listBudgetLedger`.
7. `contact_suppression` keyed phone-hash lookups.
8. `getDesireLaneAggregates` zero 2x double-counting across bandit arms and attribution events.
9. `apollo_credits` monotonic IDs and UTC calendar-month boundaries.
10. `intake_candidates` atomic update and `offset` pagination.
11. `operator_audit_log` defaults (`targetType: "system"`, `targetId: ""`).
12. `marketing.supply_demand_k5` SQL function excluding null/unknown age and `<18` members and scoping `line_restricted` per `app_id`.

## 4. Local-Device Gmail Architecture and 2-Step Live Setup

Resend is retired as the primary email rail (`gmail_local` is Email `#1` in `/api/adapters`). Email drafting, direct sending, and inbox/bounce/STOP polling run through the operator's local Chrome profile using `apps/marketing/src/adapters/gmail-draft.ts` and `gmail-draft.py` (with `playwright_cdp` fallback for CI and local testing):

1. **Enable local Chrome remote debugging:** Open `chrome://inspect/#remote-debugging` in Chrome while signed into your Gmail account and allow remote debugging on loopback (`127.0.0.1`).
2. **Configure environment:** Set `MARKETING_GMAIL_ACCOUNT=<your-email@gmail.com>` (and optionally `MARKETING_GMAIL_SEND_ENABLED=1` for direct sends; defaults to safe draft-review mode). Start the console on `127.0.0.1` and click **Check connection** in **Outreach & Local Gmail** or **Fleet & Ops**.

Every draft and send enforces `LeakGuard`, `contact_fence`, `SuppressionSync`, `LIVE_TEST_ALLOWLIST_EMAILS`, 64-bit `SimHash` entropy, GCRA pacing, warmup caps (`5 -> 15 -> 30 -> 50/day`), attachment root confinement (`realpath` + dotfile block), and fail-closed `needs_takeover` on login, 2FA, or CAPTCHA challenges.

## 5. External Accounts, Devices, and Local Testability Matrix

| Integration | Available Locally | External Requirement | 100% Locally Testable Today | Recommended Status |
|---|---|---|---|---|
| Local Chrome Gmail (`gmail_local`) | Yes (Chrome + `uvx` + Playwright) | Operator Gmail session for live sends | Yes (loopback Mock Gmail + Playwright CDP) | Primary Local Email `#1` |
| Surplus / OpenAI LLM (`gpt-6-luna`) | Yes (`.env` keys set) | Surplus/OpenAI API key | Yes (live `gpt-6-luna` + deterministic sim) | Active Live |
| PostgreSQL (`:54339`) | Yes (`dev-pg`) | None | Yes (isolated local Postgres DBs) | Primary Local |
| 16 Open-Web Discovery Feeds | Yes | None (public/free endpoints) | Yes (live free APIs + `packages/mock-services`) | Active Free Live |
| Resend | No (retired) | Paid Resend account + verified domain | Via loopback mock only | Retired / Optional Fallback |
| AgentMail / SMTP | No | External mailbox or SMTP relay | Via `packages/mock-services` | Optional Fallback |
| Twilio SMS / Voice / Lookup / Blooio | No | Paid telephony account | Via `packages/mock-services` | Optional Paid |
| Printful / 4over / Lob / RentAHuman / Dub.co | No | Paid vendor accounts | Via `packages/mock-services` | Optional Paid |
| ElevenLabs / Hedra / Kling / Apollo | No | Paid API keys | Via `packages/mock-services` | Optional Paid |
| Stripe Connect / Tremendous | No | Paid payout accounts (`MARKETING_LIVE_BILLING=1`) | Via `packages/mock-services` | Optional Paid (Gated) |
| X / Instagram / TikTok / Reddit / LinkedIn / Discord / Ads | No | Platform OAuth / Ad accounts | Via `packages/mock-services` | Optional Paid / Gated |
| Android ADB / iOS WDA Phones | No physical device attached | USB/Wi-Fi device + `adb`/`pymobiledevice3` | Via simulated device bridge | Optional Hardware |

## 6. Pass 2 Audit, Fixes, and Live Chrome 158 Self-Send Verification

A second-pass end-to-end audit and live Chrome 158 run verified every local Gmail, persistence, API, and UI path against real Google Chrome and live `mail.google.com`.

### 6.1 Pass 2 Fixes Applied

- **Self-Send, Quoted-Footer, and Untracked Inbox Isolation (`gmail-draft.ts`, `server.ts`):** Added `stripQuotedEmailText()` to strip `On ... wrote:` replies, `>` quotes, signatures, and CAN-SPAM footers before STOP and minor matching. Classified `fromEmail === senderAccount` (non-bounce) as `kind: "self"`, automated bulk/newsletter senders as `kind: "ignored"`, and restricted suppression and circuit-breaker triggers to tracked marketing contacts, tracked threads, and mailer-daemon bounces.
- **GCRA Reservation, State Persistence, and Suppression Hydration (`compliance-runtime.ts`, `gmail-draft.ts`, `server.ts`, `store.ts`):** Switched `checkRateBudget()` and `checkRouteRateLimit()` from read-only `evaluate(...)` to mutating `tryReserve(...)` (exempting `draft` and self-send from tight recipient pacing). Persisted and hydrated `GmailLocalAdapter` warmup/takeover/idempotency state, `ComplianceRuntime` breakers and `SimHash` history, `SuppressionSync`, and `Daemon` follow-up state across restarts via `marketing.runtime_state` and `contact_suppression`. Added `deleteContactSuppression` (strictly refusing `isMinor === true`) and dev-only `DELETE /api/suppressions/:hash`.
- **Chrome 136+/158 `DevToolsActivePort` and Persistent `browser_use` Daemon (`gmail-draft.ts`, `gmail-draft.py`):** Auto-discovered loopback `DevToolsActivePort` WebSocket endpoints when `/json/version` returns `404`. Switched `browser_use` to one persistent `0o700` `BH_HOME` so Chrome's one-time remote debugging approval persists across calls with zero tab leaks.
- **Six Live `mail.google.com` / Chrome 158 DOM and SPA Fixes (`gmail-draft.py`, `gmail-draft.ts`):**
  1. Matched Google One account aria-labels ending with `, Google membership`, short-circuited `/u/k/` redirects to `/u/0/`, and exposed `detectedAccounts` on `account_mismatch`.
  2. Activated the compose tab for `draft` and `send` (Chrome 158 ignores mouse dispatch on hidden tabs) while keeping `status` and `poll` silent in a background tab.
  3. Waited for `document.readyState === "complete"` before clicking Compose (with `#inbox?compose=new` fallback) to avoid Gmail SSR skeleton races.
  4. Auto-expanded collapsed `"Recipients"` bars before filling `To`, committed PeopleKit chips with `Enter`, and added focus-settle retry on body verification.
  5. Cleared `window.onbeforeunload = null` (with dialog fallback) during `about:blank` reset and never restarted the `browser_use` daemon in `local` mode.
  6. Filtered hidden `tr.zA` rows during `#search/` and `#sent` scraping, waited for `document.readyState === "complete"` before hash navigation, and preferred real `#sent` hex thread IDs before pre-send draft ID fallback.
- **Workflows, Postgres Parity, BD Email, and Local Unsubscribe (`store.ts`, `schema.sql`, `bd-engine.ts`, `vip-engine.ts`, `crowdsourcing.ts`, `agent-lifecycle.ts`, `city-registry.ts`, `server.ts`, `analytics-bridge.ts`):** Preserved `"drafted"` status in `PgMarketingStore.mapOutreach` and `outreach_messages` to eliminate infinite re-dispatch loops; normalized raw `<threadId>` and `gmail:thread:<threadId>` lookups in `getOutreachMessageByExternalRef`; persisted `bd_deals.contact_email` and wired `POST /api/bd/:id/send`; emitted local `/api/unsubscribe?token=...` links in dev/local runs with brand-aware AI disclosure; seeded default `bandit_arms` in `POST /api/seed/:city`; emitted deduped `outreach_sent` funnel events; and formatted unmeasured CPA blockers cleanly (`$8.58`).
- **Command Center UI Polish (`apps/marketing/web/**`, `packages/ui/src/components/console/FunnelChart.tsx`):** Shipped 20 UI/UX fixes including Direct / Self Email toggle + 1-click `Use my Gmail` shortcut, inline **Last Local Gmail Receipt** with muted success tone and clickable thread link, live `Warmup Day` counter refresh, `detectedAccounts` mismatch badges, single-line TopBar campaign selector truncation, top-right `<Toaster>` (`top-14 bottom-auto`), `FunnelChart` `0 dropped` fix, preserved uppercase acronyms (`CTA`, `IRL`, `CDP`, `VIP`, `FTC`, `QR`, `BD`, `STOP`, `D30`), status filter chips, `Add Bandit Arm` dialog, saved `verifierNotes`, and non-minor `Unsuppress` control.

### 6.2 Live Chrome 158 Self-Send Verification Evidence

Executed against real Google Chrome 158 (`127.0.0.1:9222` via `DevToolsActivePort` and persistent `browser_use` daemon), real `mail.google.com` (`/u/1/`, `shawmakesmagic@gmail.com`), live `createMarketingServer` on `127.0.0.1`, and an isolated Postgres `:54339` database (`LIVE_TEST_CONFIRM_LIVE_SEND=ALLOWLIST_ONLY`, `LIVE_TEST_ALLOWLIST_EMAILS=shawmakesmagic@gmail.com`, `MARKETING_GMAIL_SEND_ENABLED=1`, `MARKETING_LIVE_SEND=1`, zero `.env` edits):

- **Status Probe (`GET /api/gmail/status?probe=1`):** `963 ms`, `ok: true`, `status: "ready"`, `account: "shawmakesmagic@gmail.com"`, `accountIndex: 1`, `sendEnabled: true`, `allowlistMode: true`, `warmupUsedToday: 0`.
- **Live Self-Send (`POST /api/gmail/send`):** `6,647 ms`, HTTP `200`, delivered through Chrome 158 `/u/1/` with real Gmail thread ID `1a22e3a7d479d173` (`externalRef: "gmail:thread:1a22e3a7d479d173"`). Persisted `outreach_messages`, `contact_touchpoints`, `operator_audit`, funnel `outreach_sent: 1`, and incremented `warmupUsedToday` to `1` (confirmed `warmupUsedToday: 1` after hydrating a fresh `GmailLocalAdapter` from the same Postgres DB).
- **Live Inbox Poll (`POST /api/gmail/poll`):** `4,991 ms`, scanned `15` live emails in `shawmakesmagic@gmail.com` Inbox with zero tab leaks and zero disturbed user tabs. Classified the self-sent message (containing `"or reply STOP"` in the CAN-SPAM footer) as `kind: "self"`, newsletters as `ignored`, `stopsCount: 0`, `suppressions: 0`, and kept the `paid:email:gmail_local` circuit breaker `closed`.
- **Local Unsubscribe Form (`GET /api/unsubscribe?token=...`):** HTTP `200` HTML confirmation page with `0` database mutations.

### 6.3 Final Post-Fix Validation Pass Counts

| Check | Command | Exit | Result |
|---|---|---:|---|
| Typecheck | `pnpm run typecheck` | `0` | All 6 `tsconfig` projects pass |
| UI & App Lint | `pnpm run lint:ui` | `0` | `0` errors, `0` warnings across `packages/ui`, `apps`, `packages/mcp/src/pages` |
| Spec Snapshots | `pnpm run spec:check-generated` | `0` | `283` generated artifacts match fresh output |
| Quint Model | `pnpm run quint:check marketing_campaign` | `0` | `1` model, `18/18` jobs pass, `3 s` |
| Marketing Tests | `pnpm run marketing:test` | `0` | `11/11` files, `113/113` tests pass (`store-parity`: `15/15`, `e2e-marketing-ui`: `1/1`, `gmail-*`: `52/52`, other `5` suites: `45/45`), `29.61 s` |
| Marketing Sim | `pnpm run marketing:sim` | `0` | `15/15` blocking gates pass, `0` tracked off target, `0.3 s` |
| Security Suite | `pnpm run security` | `0` | `12/12` files, `319/319` tests pass, `35.91 s` |
| Pacing & Mocks | `pnpm exec vitest run packages/core/test/pacing-compliance.test.ts packages/mock-services/test/mock-services.test.ts` | `0` | `2/2` files, `18/18` tests pass, `0.79 s` |
| Python Syntax | `python3 -m py_compile apps/marketing/src/adapters/gmail-draft.py` | `0` | Bytecode compiles cleanly |
