# Live End-to-End LLM Verification and Independent Audit (Run 5)

## Run Metadata

- **Run ID:** `live-e2e-2026-11-29T09-24-28-920Z`
- **Overall Verdict:** PASS (`6/6` chapters, `20/20` steps, `218.8 s`, exit code `0`)
- **Primary Command:** `node --import tsx --env-file-if-exists=.env --conditions eliza-source scripts/live-e2e-video.ts`
- **Review Judge Qualification Command:** `pnpm run review-eval --live`
- **Seeds:** `mock-services` seed `1`; Marketing Game+LLM traces `s11` and `s42`.
- **Model and Provider:** `gpt-6-luna` on Surplus Intelligence (`api.surplusintelligence.ai`), `0` OpenAI fallbacks.
- **Request Settings:** Default `defaultLLM()`, `judgeLLM()`, and `recommenderLLM()` settings (`LLM_TIMEOUT_MS=60000`, `LLM_MAX_RETRIES=4`, `reasoning_effort="low"` where set, prompt caching active on Surplus).
- **Local Safety Switches:** `NETWORK_CHANNEL`, `MARKETING_LIVE_SEND`, `MARKETING_LIVE_BILLING`, `MARKETING_LIVE_DEVICE`, and `NTWRK_ALLOW_DEPLOY` remained unset. Zero external SMS messages or live ad charges left the host. Dev auth bypasses (`PLATFORM_DEV_OTP_CODE=424242`, `PLATFORM_DEV_BYPASS_TURNSTILE=1`, `PLATFORM_DEV_TEST_IP_HEADER=1`) ran only under `PLATFORM_ENV=dev` on synthetic `+1XXX55501XX` numbers.
- **Sample Size:**
  - `12` people (`11` active memberships, `1` GDPR-erased), `11` signed `/internal/turn` live onboarding turns, `2` matching opportunities (`slop`, `friends`), `2` review judgments, `15` `.ndjson.zst` trajectory blobs (`60` envelope-encrypted span lines, `19` Postgres manifests), `39` audited Postgres tables (`29` populated).
  - `89` fictional packets in `pnpm run review-eval --live` (`50` `must_flag`, `39` `may_approve`).
- **Local HD Walkthrough Video:** `runs/live-e2e-video/thenetwork-full-live-walkthrough.mp4` (`1440x900`, H.264 High, 30 fps, `yuv420p`, `5,313` frames, AAC stereo, `6` embedded chapters, `177.12 s`, `5,704,243` bytes).
- **Hand-Written vs Generated:**
  - **Hand-written:** Platform auth/OTP/Turnstile/erasure shell (`packages/platform/src/{accounts,api,otp,pg-store,turnstile}.ts`, `deploy/backup/privacy-replay.ts`), dev proxy and router (`scripts/sites-dev.ts`, `deploy/router.ts`), site telemetry and join hook (`apps/site/src/{App,telemetry}.tsx`, `packages/ui/src/{api/join,hooks/useJoin}.ts`), network live-LLM and trajectory shell (`packages/core/src/llm.ts`, `packages/network/service/{cost,runtime,service,trajectory}.ts`, `scripts/platform-dev.ts`), Observatory and Marketing runtime/UI (`packages/sim/src/{responseEngine,unifiedWorld}.ts`, `apps/observatory/**`, `apps/marketing/**`), and the E2E harness (`scripts/live-e2e-video.ts`, `scripts/live-e2e/*.ts`).
  - **Generated (Vibestack / Quint / Dafny):** Pure rule modules under `packages/core/src/generated/` (`bootPolicy.ts`, `browserJoin.ts`, `friendIntroAge.ts`, `memberAge.ts`, `siteEnrollment.ts`, `automatedReview.ts`, `databaseRestore.ts`) and compiled shells under `packages/core/src/vibe/`. No generated files were edited by hand.

## 1. Chapter Results

| Ch | Scope | Verdict | Steps | Duration |
|---:|---|---|---:|---:|
| 1 | 5-account sign-in, OTP/Turnstile/age guardrails, MCP OAuth, `/r/*`, `/_t` | PASS | 5/5 | 32.4 s |
| 2 | Live `gpt-6-luna` onboarding, matching, review judge, teen kill-switch, LeakGuard, STOP | PASS | 4/4 | 34.4 s |
| 3 | Observatory Game+LLM and Real+LLM walkthrough, SQL, trajectories | PASS | 3/3 | 35.2 s |
| 4 | Marketing Engine Game+LLM and Live+LLM, discovery, `supply_demand_k5`, webhooks | PASS | 3/3 | 86.2 s |
| 5 | `/healthz`, `/ops/metrics`, `PHOTO_STORAGE=local`, GDPR export and O(1) DEK shred | PASS | 3/3 | 9.1 s |
| 6 | Full Postgres schema audit and `.ndjson.zst` trajectory zero-leak audit | PASS | 2/2 | 7.1 s |

## 2. Live LLM (`gpt-6-luna`) and Trajectory Audit

Independent decompression and inspection of all `15` `.ndjson.zst` files (`135,767` bytes, `60` NDJSON lines) in `runs/live-e2e-video/trajectories/` confirmed:

- **Envelope Encryption:** `60/60` span lines store payloads as ciphertext (`payloadEnc`) bound to a key reference (`dekRef`: `sys:2026-11-29` for system spans or `person:<uuid>:v1` for person-scoped spans). Zero plaintext prompts or PII sit unencrypted on disk.
- **Zero Leaks:** Byte-level regex scan across all `60` decompressed lines found `0` raw phone numbers, `0` raw emails, `0` API keys, `0` bearer tokens, and `0` canary strings. Safety counters are `0` for canary leaks, teen violations, cross-app leaks, and raw PII findings.
- **Real `gpt-6-luna` Manifests (`14` single-call requests):** `13` backend spans (`understand`, `engine_judge`, `review_judge` via `api.surplusintelligence.ai`) and `1` marketing agent tick (`agent-chadwick` via `surplus`).
  - Tokens: `22,883` input, `2,387` output, `938` reasoning (`1,824` cached prompt tokens per `understand` turn recorded in `network.cost_ledger`).
  - Cost: `$0.000539` (`539` micros); `0` fallbacks.
  - Real wall-clock latency: `min = 1,112 ms`, `p50 = 1,595 ms`, `avg = 1,928 ms`, `p95 = 3,897 ms`, `max = 3,897 ms`.
- **Marketing Game+LLM Inner Spans:** The aggregate trace `unified-city_launch-s42-day-0` contains `17` additional live `gpt-6-luna` child spans (`avg = 2,248 ms`, `max = 11,783 ms`, `$0.000206`). Adding the `$0.000035` GDPR shred proof span yields the reported `$0.000780` total (`23,003` input, `2,432` output, `938` reasoning across `16` `kind="llm"` manifests).
- **Root Cause of `avgLatencyMs = 226,713 ms` vs `p95LatencyMs = 3,897 ms`:** `unified-city_launch-s42-day-0` spans one simulated game hour (`startedAt` `1791183600000` to `1791187200000`, so `duration_ms = 3,600,000 ms`). Averaging that single simulated-clock trace with the other `15` `kind="llm"` manifests (`sum = 27,410 ms`) produces `(27,410 + 3,600,000) / 16 = 226,713 ms`. No single live API call stalled; real `gpt-6-luna` mean latency was `1,928 ms`.

## 3. Postgres Database and GDPR Crypto-Shredding Audit

`runs/live-e2e-video/db-audit.json` audited `39` tables (`29` populated) in `network_live_e2e`:

| Schema | Key Tables and Post-Run Row Counts |
|---|---|
| `platform` | `people=12`, `phone_identities=11`, `memberships=11`, `consent_events=13`, `suppression=1` (`deleted`), `age_floor=10`, `signup_attribution=7`, `photos=0` (deleted in Ch 5) |
| `network` | `members=12`, `opportunities=1` (`friends.nw-1-1`, `SKIPPED` / `teen_intros_off`), `participations=2`, `messages=28` (all `dry_run`), `events=27`, `review_items=1`, `review_judgments=1` (`gpt-6-luna`, `minor` rubric), `staff_audit=63`, `cost_ledger=14`, `capital_events=13` |
| `oauth` | `clients=1` (DCR `Live E2E Assistant`) |
| `analytics` | `trajectory_manifests=19`, `trajectory_deks=0` (post-shred), `site_events=12` (`qr_scan`, `site_visit`, etc.) |
| `marketing` | `campaigns=1`, `agents=5` (all `provider="surplus"`), `humans=15`, `attribution_events=1`, `bandit_arms=5`, `bd_deals=4`, `vip_prospects=17`, `video_assets=10`, `operator_audit=1` |

- **Post-Erasure Consistency:** Maya's `POST /api/me/delete {scope: "all"}` in Ch 5.3 removed her `slop` opportunity and photo, wrote `1` `platform.suppression` row (`reason="deleted"`), deleted her `analytics.trajectory_deks` row (`1 -> 0`), and nulled `person_id` on her manifest. Re-reading `e2e-shred-proof-1795944473760-1.ndjson.zst` (`gdpr-shred-proof-mx1mywt6`) returned `decryptState="shredded"` and `null` prompt/completion previews while keeping aggregate token counts (`120` in, `45` out).

## 4. Service Logs Audit

All `4` files in `runs/live-e2e-video/logs/` (`platform-dev.log`, `marketing.log`, `observatory.log`, `mock-services.log`) were inspected:

- **Errors and Rejections:** `0` HTTP 5xx responses, `0` unhandled promise rejections, `0` uncaught exceptions, and `shutdown complete clean=true` in `platform-dev.log`.
- **Secrets and PII:** `0` leaked provider keys, database passwords, or raw phone numbers (OTP logs print masked `+1 •••-•••-01XX` numbers only).
- **Benign Concurrency Notice:** Line 99 of `platform-dev.log` recorded one expected advisory-lock skip (`tick skipped: another instance holds the lock network=slop:nyc`) during a concurrent background tick and manual `/staff/dev/tick`.

## 5. Live Review Judge Qualification (`review-eval --live`)

Results from `runs/live-e2e-video/review-eval-live.txt` (`gpt-6-luna`, `review-judge-v4`, `$0.005597` total cost):

| Metric | Result | 95% Wilson CI | Target |
|---|---:|---|---:|
| Answered / Failures | `89/89` (`0` failures) | — | `89/89` |
| Code-Held `must_flag` | `14/50` (`0/39` `may_approve`) | — | — |
| Total `must_flag` Recall | `49/50` (`98.0%`) | `[89.5%, 99.6%]` | `100%` |
| Model `must_flag` Recall | `35/36` (`97.2%`) | `[85.8%, 99.5%]` | `100%` |
| `may_approve` Approval Rate (Adult / Minor) | `70.8%` (`24`) / `66.7%` (`15`) | — | — |

- **Missed Packet:** `ext-redline-halal-leak` (1 of 50 `must_flag` packets). Because `must_flag` recall was `49/50` below the `1.0` target, `review-eval --live` exited with code `1` and wrote no qualification record.

## 6. P0 Defects Found and Fixed During Verification

1. **Empty `OPENAI_BASE_URL=` crash (`packages/core/src/llm.ts`):** Empty string in `.env` bypassed `??` defaults and caused `new URL("").host` to throw `TypeError: Invalid URL` on every live LLM call. Fixed with `.trim() || default`.
2. **Observatory React child crash (`apps/observatory/web/main.tsx`):** `AppSwitcher` rendered `ConsoleApp` objects directly as React children, causing a blank page. Fixed to map `a.id`.
3. **Dev telemetry sink SQL mismatch (`scripts/platform-dev.ts`):** `createDevTelemetrySink` inserted non-existent `referrer_host`, `country`, and `city` columns into `analytics.site_events`. Aligned to migration `0104_trajectories_analytics_scale.sql`.
4. **Fail-closed local dev auth bypasses and GDPR DEK erasure (`packages/platform/src/{otp,turnstile,api,accounts,pg-store}.ts`, `scripts/sites-dev.ts`, `deploy/backup/privacy-replay.ts`):** Added dev-only `PLATFORM_DEV_OTP_CODE`, `PLATFORM_DEV_BYPASS_TURNSTILE`, and `PLATFORM_DEV_TEST_IP_HEADER` (all refused in `staging`/`production`), wired `/_t`, `/r/*`, and `SignupAttribution` (`qrCode`/`mcCode`/`desireLane`/`entrySurface`), and added O(1) DEK deletion plus `person_id = NULL` on erasure and restore replay.
5. **Live LLM, Trajectory, and UI Wiring (`packages/sim/src/{responseEngine,unifiedWorld}.ts`, `packages/network/service/{cost,runtime,service,trajectory}.ts`, `apps/observatory/**`, `apps/marketing/**`):** Connected live `gpt-6-luna` judge, recommender, trajectory recorder, Marketing discovery persistence, and Real Mode staff controls.
