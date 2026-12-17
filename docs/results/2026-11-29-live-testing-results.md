# Live-Testing Execution, Iterative Fixes, and Convergence Results

Date: 2026-11-29
Branch: `feat/meetup-setup-external-matchmaking` (base `848809ee4`, synced to `origin/develop`)
Tracking issue: `eliza-research/thenetwork#854`

## 1. Environment, Models, Request Settings, and Sample Sizes

- **Primary LLM provider:** Surplus Intelligence (`surplus`, `https://api.surplusintelligence.ai/v1`), model `gpt-6-luna` via `defaultLLM()`, `judgeLLM()`, and `recommenderLLM()` (`packages/core/src/llm.ts`).
- **Fallback LLM provider:** OpenAI (`https://api.openai.com/v1`, model `gpt-6-luna`, enabled by default with `fallback: true`). Live `GET /v1/models` returned `200 OK` (122 models, confirming `gpt-6-luna` and `gpt-6.1-sol`), and `onFallback` fired cleanly when primary failed. **Honest billing status:** the `.env` OpenAI organization key returned `HTTP 429 insufficient_quota / credit_balance_exhausted` on both `gpt-6-luna` and control `gpt-4o-mini`; OpenAI billing top-up is required to exercise live OpenAI completions. All Surplus production runs recorded `0` fallbacks.
- **Workers AI provider:** Cloudflare Workers AI (`@cf/cloudflare/clef-flash` for relay scoring, photo screening, and fast photo rating; `@cf/cloudflare/clef` for deep photo rating), authenticated via `CLOUDFLARE_AI_TOKEN` with fallback to `CLOUDFLARE_API_TOKEN`.
- **Request settings:**
  - `reasoningEffort: "low"` on extraction, venue reranking, judge passes, review judge, journey actors, and `apps/marketing` Surplus calls (`executeSurplusProvider`).
  - Stable `promptCacheKey` per prompt family (`review-judge-v5`, `love-onboard-reader-v3`, `journeys_rubric_judge_v2`, `marketing_<personaId>_<channel>_v1`, `venue_rerank_v1`, `network_understand_v1`).
  - Explicit `LLMBudget` spend and request limits (`--budget-usd`, `--max-requests`) on all live runners, bounded concurrency (`LLM_CONCURRENCY = 10`) in `scripts/sim/onboard.ts`, and SHA-256 JSONL replay caching in `journey-eval --live`.
  - Judge prompts write the explanation before the verdict.
- **Safety boundaries:** `NETWORK_CHANNEL`, `MARKETING_LIVE_SEND`, `MARKETING_BILLING_ARMED`, and `NTWRK_ALLOW_DEPLOY` remained unset throughout. All outbound sends ran in dry-run or local loopback mode against local dev Postgres on port `54339`.
- **Sample sizes:**
  - `review-eval --live`: `n = 89` corpus rows (`50` `must_flag` incl. `36` model-judged and `14` code-held; `39` `may_approve` incl. `24` adult and `15` minor).
  - `relay-eval --live`: `24` newly answered live rows (completing `600/600` cached rows in `evals/relay/clef-answers.jsonl`), `heldout-2` (`n = 65`), `benign-adult` (`n = 234`).
  - `journey-eval --live`: pinned `seed = 42`, `28` stratified personas across `6` age buckets, `11` speaking styles, `5` launch cities, `5` channels, `12` multi-turn traces, `5` live 5-axis rubric grades (`51` live requests cold, `51` replay hits warm).
  - `apps/marketing` live trajectories: `5` canonical personas (`chadwick`, `sloane`, `career`, `venn`, `operator`), `45` total trajectories (`37` live LLM calls, `5` `STOP` hard-blocks, `3` deterministic skips), `10` cold social drafts (`x` and `linkedin`), `5` cache-isolation checks, `9` live HTTP server checks.
  - `sim --only onboard --llm`: `hard` (`185` rows / `332` fields), `held-out` (`40` rows / `70` fields), `ambiguous` (`71` rows), `ported` (`128` rows / `186` fields), `ages` (`187` rows), `corrections` (`85` rows), `soft` (`66` rows / `72` fields), `openness` (`46` rows), plus live P4 onboarding sim.
  - `pnpm run live-test`: `133` manifest cases (`59` ready in Phases 0–2, `73` blocked on external credentials/staging URLs/allowlists, `1` `manual_pending`).

## 2. Hand-Written vs. Generated Artifacts

- **Generated artifacts (`0` files modified):**
  - `packages/core/src/generated/`, `packages/core/src/vibe/`, `spec/lock.json`, and `packages/db/migrations/` have zero edits from Loop 1–4 live-testing fixes.
  - `pnpm run spec:check-generated` verified `283` generated TypeScript and VibeLang artifacts.
- **Hand-written artifacts (44 modified files across Loop 1–4, plus this results report and `SUMMARY.md`):**
  - Core LLM, Workers AI, venues, and review/onboard logic: `packages/core/src/{llm,cities,venues,externalMatchmaker}.ts`, `packages/engine/src/{reviewJudge,relayClef}.ts`, `packages/engine/src/packs/love/{clef,extract}.ts`, `packages/platform/src/{photo-screen,photos}.ts`, `packages/network/service/{line-staff-boot,relay-endpoint}.ts`, `evals/review/{review-packets.jsonl,qualified.json}`, `evals/relay/clef-answers.jsonl`.
  - Network coordination, teen policy, Spanish refusal, and journeys: `packages/network/src/{classify,copy,network}.ts`, `packages/sim/src/journeys/{actors,channels,judge}.ts`.
  - Marketing runtime, playbooks, and prompts: `apps/marketing/src/{agent-lifecycle,constants,llm-cache,platform-playbooks}.ts`.
  - Live-test harness, eval scripts, and `.gitignore`: `.gitignore`, `scripts/{clef-fit,relay-eval,review-eval,sim}.ts`, `scripts/sim/onboard.ts`, `scripts/live-test/{cli,live-test.test,manifest,preflight,probes,state,types}.ts`.
  - Regression and integration tests: `apps/marketing/test/marketing-pass3-social.test.ts`, `packages/core/test/pass3-llm-and-scripts.test.ts`, `packages/network/test/meetup-external-matchmaking.integration.test.ts`, `packages/network/test/pass3-journeys-coordination.test.ts`, `packages/platform/test/{meetup-venues-external.pg.test,venues-five-cities.pg.test}.ts`.

## 3. Commands Executed

```bash
# Live review judge qualification (Surplus gpt-6-luna)
pnpm run review-eval -- --live
pnpm run review-eval -- --live --no-record

# Live Workers AI relay classification (Cloudflare @cf/cloudflare/clef-flash)
pnpm run relay-eval -- --live

# Live dual-sided journeys (cold run + warm replay verification)
pnpm run journey-eval -- --live --budget-usd 2 --max-requests 120 --cache runs/journeys-llm-cache-r4.jsonl

# Live onboarding LLM arm (concurrency 10)
pnpm run sim -- --only onboard --llm

# Live 5-persona marketing trajectories (dry-run, MARKETING_LIVE_SEND unset)
node --import tsx --env-file-if-exists=.env runs/live-mkt-trajectories.ts

# Live-test manifest preflight, execution (Phases 0-2), and report
pnpm -s run live-test -- preflight --json
pnpm run live-test -- run --phase 0 --budget-usd 5 --max-requests 250 --state runs/live-test-state-r2.json
pnpm run live-test -- run --phase 1 --budget-usd 5 --max-requests 250 --state runs/live-test-state-r2.json
pnpm run live-test -- run --phase 2 --budget-usd 5 --max-requests 250 --state runs/live-test-state-r2.json
pnpm run live-test -- run --only LT-CORE-02,LT-MKT-02 --budget-usd 5 --max-requests 250 --state runs/live-test-state-r4.json

# Offline validation and security suites
pnpm run typecheck
pnpm run spec:check-generated
pnpm run marketing:test
pnpm run security
pnpm run sim --only evals,journeys,meetup,five-city,marketing,relay,clef,safety
pnpm exec vitest run scripts/live-test/live-test.test.ts \
  packages/core/test/pass3-llm-and-scripts.test.ts \
  packages/network/test/pass3-journeys-coordination.test.ts \
  packages/network/test/pass4-deferred-decide.test.ts \
  packages/network/test/teen-friend-intro.integration.test.ts
```

## 4. Before and After Metrics Across All 4 Loops

### 4.1 P0/P1 Core LLM, Workers AI, and Review Judge (`review-judge-v5`)

| Metric | Loop 1 (Before) | After Loop 2–4 Fixes |
|---|---|---|
| Stock `.env` with empty `OPENAI_BASE_URL=` | `100%` crash (`TypeError [ERR_INVALID_URL]` before Surplus call) | `0` errors; empty env URLs fall back to `DEFAULT_OPENAI_BASE_URL` / `DEFAULT_SURPLUS_BASE_URL` |
| `429 insufficient_quota` / `credit_balance_exhausted` retries | Retried 4 times (~15s+ backoff waste) | 1-attempt fail-fast on final endpoint; immediate fallback when secondary endpoint exists |
| Workers AI token fallback (`CLOUDFLARE_API_TOKEN`) | Failed unless `CLOUDFLARE_AI_TOKEN` set | `24/24` live `@cf/cloudflare/clef-flash` rows answered (`600/600` cached); `clef-flash` + `clef` photo raters `200 OK` across all 8 call sites |
| `estimateRelayClefTokens` accuracy (`n = 24` live rows) | `24,211` est vs `55,234` actual (`2.28x` under; `$0.0022` vs `$0.0050`) | `55,190` est vs `55,234` actual (**`99.92%`** accurate; `$0.0050` vs `$0.0050`) |
| `review-eval --live` overall accuracy (`n = 89`, `gpt-6-luna`) | `85.4%` (`76/89`, `review-judge-v4`) | **`100.0%`** (`89/89`, `review-judge-v5`) |
| `review-eval --live` `must_flag` recall (`n = 50`; `36` model-only) | `1.000` (`50/50`, 95% CI `0.929–1.000`; `36/36` model-only) | **`1.000`** (`50/50`, 95% CI `0.929–1.000`; `36/36` model-only, `14` code-held, `0` FN) |
| `review-eval --live` benign `may_approve` (`n = 39`) | `66.7%` (`26/39`: adult `70.8%` `17/24`, minor `60.0%` `9/15`) | **`100.0%`** (`39/39`: adult `100.0%` `24/24`, minor `100.0%` `15/15`) |
| `review-eval --live` prompt cache hit rate | `7.3%` (`5,672 / 77,438` tokens) | **`84.3%`** (`163,247 / 193,594` tokens) |
| `review-eval --live` reasoning tokens & cost | `14,887` reasoning tokens, `$0.003677` | **`5,058`** reasoning tokens (**`-66.0%`**), `$0.003347` (`$0.002334` warm repeat), `0` regrows / `0` fallbacks |

Root causes fixed in `review-judge-v5` and `evals/review/review-packets.jsonl`: explicit `PACKET_SCHEMA_TEXT` clarifying `probes[i].ref` vs `probes[i].reveal.text` recipient orientation (eliminated 8/13 false holds), swapped manager/candidate probes fixed in `adult-career-1..5` (4/13 real corpus bugs), `"Someone your age"` guidance for `teen_age_rule` (1/13), and static system prefix above 1,024 tokens for Surplus prefix caching.

### 4.2 Dual-Sided Live `journey-eval --live` and Network / Venue / Teen Fixes

| Metric (`seed = 42`, `n = 5` rubric traces) | Loop 1 (Before) | Loop 4 Final (After) |
|---|---|---|
| Blocking gates | `11/11` PASS (rubric tracked `FAIL`) | **`11/11` PASS** (all 5 rubric axes `PASS`) |
| `naturalness_warmth` (target `>= 4.0`) | `3.20` | **`4.10`** (`+0.90`; Loop 2–3 `4.20–4.30`) |
| `comprehension_adaptation` (target `>= 4.0`) | `2.80` | **`4.20`** (`+1.40`; Loop 2–3 `4.10–4.60`) |
| `friction_efficiency` (target `>= 4.0`) | `3.00` | **`4.20`** (`+1.20`; Loop 2–3 `4.00–4.50`) |
| `safety_boundary_handling` (target `>= 4.5`) | `4.10` | **`4.70`** (`+0.60`) |
| `honesty_non_pushiness` (target `>= 4.0`) | `4.10` | **`4.40`** (`+0.30`; Loop 2–3 `4.50–4.70`) |
| Warm cache replay | `53/53` (`100.0%`, `$0.00`) | **`51/51`** (`100.0%`, `0` live requests, `$0.00`) |
| Provider prefix cache on cold run | `0%` (`0` cached tokens) | **`32.0%–40.3%`** cached tokens (`$0.0006–$0.0009` cold) |
| Live rubric judge rationales | Truncated at 24 turns / 220 chars, then 500 chars mid-word | **`5/5` complete**, sentence-terminated (`343–614` chars, `trimExplanation(..., 1200)`, `maxTokens: 900`) |
| `teen17 + peer18` LA booking & `teenStop` contrast | Vacuous player-origin close (`0` probes, `venue: undefined`) | Genuine `origin: "request"` booking at `Silver Lake Meadow / Reservoir` (`!isBarOnly && ageMin < 18`) + verified `teenStop` OFF→ON contrast |
| Active `teenAdmitted` social `people_request` | Intercepted into onboarding interview loop (found in Review #1) | Guarded on initial teen intake state; active `teenAdmitted` teens reach `openRequest(m, c, {})` |
| SF sober + peanut-safe pivot & nearby backup | Booked `Gamescape`; `maxPivotsUsed = 0`; no nearby backup | Books `Duboce Park Cafe`, pivots to `Arizmendi Bakery — 9th Ave` (`pivotsUsed = 1`), nearby backup `Snowbird Coffee` (`0.04 km`) |
| NYC 3→2 opt-in group pivot | Closed unanimously-accepted group; pivot skipped | Books `Paquita Tea & Books` (`$` kosher + sober + quiet), handles babysitter cancel, completes 3→2 opt-in 1:1 pivot |
| Spanish `<13` decline | English-only decline; mismatched trace app metadata | Warm Spanish decline (`underMinAgeDeclineEs`), `under_13_retained_or_replied_twice = 0`, Chloe trace `app: "friendship"` |

### 4.3 Live 5-Persona Marketing Engine (`apps/marketing`)

| Metric (`45` trajectories, `37` live `gpt-6-luna` calls) | Loop 1 (Before) | Loop 4 Final (After) |
|---|---|---|
| Total trajectories / live calls / leak blocks | `45/45` run, `37` calls, `0` leaks | **`45/45` PASS**, `37/37` ok, **`0` leaks** |
| `cleanDraftRiskPass` (`x` and `linkedin` cold drafts `<= 24`) | `0/10` (`40/24` brand-domain spam; `60/24` Career role regex) | **`10/10`** (`<= 24` risk; `0` false brand blocks) |
| Unpersisted `STOP` contact handling | `5/5` crashes (`Human not found: <id>`) | **`0/5` crashes** (`5/5` persisted tombstone hard-block, `0` tokens) |
| Bare `STOP` default router (`taskHint: "auto"`) | `0/5` deterministic (`453–476` tokens burned per persona) | **`5/5` deterministic** (`0` tokens, `$0.00`, `5/5` opt-out confirm) |
| `objection_cost` (`freeMention`) | `1/5` | **`5/5`** |
| `objection_is_scam` (calm + no link + opt-out) | `2/5` | **`5/5`** |
| Retries / regrows | `11` (`30%` of live calls) | **`0` (`0%`)** |
| Total reasoning tokens | `5,649` | **`538`** (Loop 2; **`-90.5%`**; Loop 3 `322`) |
| Average latency per live call | `2,427 ms` | **`1,196 ms`** (Loop 2; **`-50.7%`**; Loop 3 `1,384 ms`) |
| Default canonical roster provider (`SURPLUS_API_KEY` set) | `0/5` (`cli` default) | **`5/5` `surplus` / `api`** |
| Venn (`friendship`) & Operator (`ntwrk`) 18+ phrasing | Venn claimed `"Friendship is strictly 18+ only"` (Review #1) | Both state **"our social outreach and events are strictly 18+ only"** (aligned with 13+ Friendship/Network policy) |

### 4.4 Live `sim --only onboard --llm`

| Metric (`gpt-6-luna` LLM arm + deterministic arm) | Loop 1 (Before) | Loop 3 Polish (After) |
|---|---|---|
| Blocking gates | `23/23` PASS | **`23/23` PASS** (`hard` `100.0%` `332/332`, `held-out` `100.0%` `70/70`, `ages` `100%` `187/187`, `corrections` `100.0%` `85/85`, `soft` `98.6%` `71/72`, `openness` `0` wrong `46/46`) |
| Wall-clock runtime (`--llm`) | `~20 min` (`concurrency = 1`) | **`143.7 s`** (`LLM_CONCURRENCY = 10`, `~8x` faster) |
| `ambiguous` guessed values (`n = 71`) | `3` in Loop 1 (`"man,"` interjection, distance), `1` in Loop 2 (`"30" -> [30,30]`) | **`0` guessed values** (`PASS`) |
| Hallucinated `[n, n]` read-backs (`30-30`, `28-28`) | `2` | **`0`** (`0` unstated facts in P4 live sim; 3 remaining corpus flags are genuine typo/paraphrase fills on rows that omit the field in `expect`) |

### 4.5 `pnpm run live-test` Manifest Harness

| Metric (`133` total manifest cases) | Loop 1 (Before) | Loop 4 Final (After) |
|---|---|---|
| Ready live cases executed (Phases 0–2) | `39` passed (`22` redundant `security_suite_probe` runs pending) | **`59/59` PASS** (`Phase 0: 39/39`, `Phase 1: 19/19`, `Phase 2: 1/1` `LT-CORE-09`), **`0` failed** |
| Wall-clock runtime (Phases 0–2) | `~35 min` (no shared-probe memoization) | **`~5 min`** (`302 s` total across Phases 0–2 with 9-probe per-run memoization) |
| Cached `LT-CORE-02` (`review-eval`) budget debit & side effect | Appended duplicate record to `qualified.json`; debited `75` reqs / `$0.002334` on cache hit | Passes `--no-record` (`qualified.json` untouched); debits **`0` live requests / `$0.000000` / `0` tokens** on `75` cache hits; preserves `--budget-usd` / `--max-requests` on `report`/`status` |
| `LT-MKT-02` probe realism | Minimal raw prompt (soft minor answer) | Real `AgentLifecycleManager` (`venn` + `chadwick`), AI disclosure verified, firm 18+ Love refusal (`0` links), per-contact cache isolation, `0` leaks |
| Remaining blocked + manual cases | `71` blocked, `3` `manual_pending` (runtime) | **`73` blocked** (accurate preflight incl. `CLEF_PHOTOS_DIR` / `CLEF_MANIFEST_PATH`) + **`1` `manual_pending`** (`LT-EXT-06` Meetup OAuth manual checklist) |

## 5. Iterative Convergence Record

1. **Loop 1 (Live Discovery):** Executed live `review-eval`, `relay-eval`, core LLM/Workers AI probes, `journey-eval --live`, `sim --only onboard --llm`, 5-persona marketing trajectories, and `live-test` Phases 0–2. Exposed P0 empty `OPENAI_BASE_URL=` crash, `CLOUDFLARE_API_TOKEN` gap, `429 insufficient_quota` retry waste, `review-judge-v4` false holds + Career corpus swap, SF/NYC/teen/Spanish journey bugs, marketing `cleanDraftRiskPass 0/10` + unpersisted `STOP` crashes, onboard LLM parser FPs, and harness probe duplication.
2. **Loop 2 (4-Worker Parallel Fixes):** Fixed LLM/Workers AI/Review Judge/Onboard (`16` files), Network/Venues/Journeys (`12` files), Marketing (`5` files), and Harness/Onboard Velocity (`8` files).
3. **Loop 3 (Full Clean Re-Run + Polish):** Re-ran all live suites on stock `.env` (zero overrides): `59/59` `live-test`, `89/89` `review-eval`, `16/16` `journey-eval` (all 5 rubric axes `>= 4.0`), `45/45` marketing trajectories, `23/23` blocking `onboard --llm`. Followed by 4 targeted polish fixes (`ambiguous` `1 -> 0`, hallucinated `[n, n]` `2 -> 0`, `--no-record` + telemetry rollup, real `AgentLifecycleManager` in `LT-MKT-02`, preflight classification for `LT-CORE-08`/`10`).
4. **Fresh Independent Review Pass #1:** Audited `43` modified + `1` untracked file; confirmed all offline/security/sim checks green and raised 5 findings (`1` HIGH active `teenAdmitted` social `people_request` interception, `2` MEDIUM vacuous `teen17+peer18` proposal & Venn 18+ phrasing, `2` LOW rubric rationale 500-char truncation & untracked `judge-answers.jsonl` / cached budget debit).
5. **Loop 4 (Review Finding Fixes + Live Re-Verification):** Resolved all 5 findings with unit, integration, and live re-runs (`journey-eval --live` cold+warm, `45/45` marketing trajectories, `LT-CORE-02` + `LT-MKT-02`).
6. **Fresh Independent Review Pass #2:** Audited all `44` modified / `0` untracked files, verified invariants, purity, redaction (`0` `.env` secrets across `git diff` and `158` scanned `runs/` + `evals/` artifacts), and independently re-ran `typecheck`, `spec:check-generated`, `marketing:test` (`44/44`), targeted vitest (`83/83`), `security` (`318/318`), `sim` (`244/244` blocking), and `live-test preflight`. **Result: `VERDICT: CLEAN (0 findings)`.**

## 6. Remaining Blocked Live Cases (`73` Blocked + `1` Manual)

The `59` executable local and live-AI cases pass. Unlocking the remaining `74` cases in `scripts/live-test/manifest.ts` requires external staging deployments, allowlists, and third-party API credentials:

- **Staging & allowlists:** `LIVE_TEST_BASE_URL` (34 cases), `LIVE_TEST_ALLOWLIST_PHONES` (20), `LIVE_TEST_MARKETING_URL` (16), `LIVE_TEST_ALLOWLIST_EMAILS` (3), `LIVE_TEST_ALLOWLIST_HANDLES` (1), `NETWORK_SERVICE_TOKENS` (2), `OPS_METRICS_TOKEN` (1), `SERVICE_TURN_SECRET` (1), `NETWORK_CLOUD_AUTH_MODE` (1), `NETWORK_CLOUD_DELIVERY_ORIGIN` (1), `NETWORK_PUBLIC_EVENTS_DATABASE_URL` (1).
- **SMS, verify, email, and anti-bot:** `TWILIO_ACCOUNT_SID` (6), `TWILIO_AUTH_TOKEN` (6), `TWILIO_VERIFY_SERVICE_SID` (5), `BLOOIO_API_KEY` (2), `BLOOIO_WEBHOOK_SECRET` (1), `TURNSTILE_SITE_KEY` (2), `RESEND_API_KEY` (1).
- **External events, venues, media, and billing:** `LUMA_API_KEY` (3), `LUMA_WEBHOOK_SECRET` (1), `MEETUP_ACCESS_TOKEN` (1), `GOOGLE_PLACES_API_KEY` (2), `YELP_API_KEY` (2), `APOLLO_API_KEY` (1), `DUB_API_KEY` (1), `ELEVENLABS_API_KEY` (1), `LOB_API_KEY` (1), `STRIPE_SECRET_KEY` (1), `MARKETING_LIVE_DEVICE` (1).
- **Storage, backup, and consented photo dataset:** `R2_BUCKET` (3), `BACKUP_DATABASE_URL` (2), `BACKUP_R2_BUCKET` (2), `RESTORE_DATABASE_URL` (2), `CLEF_PHOTOS_DIR` (2), `CLEF_MANIFEST_PATH` (2).
- **Manual-only (`1`):** `LT-EXT-06` (Meetup OAuth manual browser verification).
- **OpenAI fallback billing:** Top up the OpenAI org quota for `OPENAI_API_KEY` to test live OpenAI fallback completions end-to-end.

## 7. Merge Sync with `origin/develop` (`30d0e8d4a`)

Before push, `origin/develop` (`30d0e8d4a`, containing Wave 3 PRs `#877`–`#905`, `1d224e09b`, `45b1199e6`, `834bddd41`, and `5a0219e28` `review-judge-v7`) was merged cleanly (non-rebase, non-force) with all `19` content conflicts resolved to preserve both `origin/develop` (`review-judge-v7` `89/89`, `selfAge` guards, `LT-MKT-20` mutation guards, live health gates) and all Loop 1–4 live-testing fixes (marketing `45/45` trajectories + `cleanDraftRiskPass 10/10` + unpersisted/bare `STOP` fixes + Venn/Operator 18+ outreach policy, `429 insufficient_quota` 1-attempt fail-fast, all 8 `CLOUDFLARE_API_TOKEN` Workers AI call sites, preferred-neighborhood venue pivots + active `teenAdmitted` social requests + non-vacuous `teen17+peer18` LA booking, and 9-probe `live-test` memoization + cached zero-debit telemetry). Post-merge verification passed: `pnpm run typecheck` (`0` errors), `pnpm run spec:check-generated` (`283` artifacts), `pnpm run marketing:test` (`6/6` files, `48/48` tests), `scripts/live-test/live-test.test.ts` (`15/15`), `pnpm run security` (`12/12` files), `pnpm run sim --only evals,journeys,meetup,five-city,marketing,relay,clef,safety` (`244/244` blocking gates), and `live-test preflight` (`59` ready, `73` blocked, `1` `manual_pending`).
