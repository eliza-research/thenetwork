# Next Expansion: Canonical Tag Graph, Career Work Modes, Local Exchange, External Fallback, and MCP Strategy A

**Date:** 2026-11-30  
**Branch:** `develop-next`  
**Authorship:**
- **Generated (tool-owned via `pnpm run spec:sync`):** 288 verified artifacts under `packages/core/src/generated/` and `packages/core/src/vibe/` (4 new specs: `spec/tagPolicy.md`, `spec/careerGig.md`, `spec/localExchange.md`, `spec/externalFallback.md`; 7 updated specs + `spec/matchLane.proof.dfy`; 80/80 Dafny proofs passing; `spec/lock.json` untouched).
- **Generated (plugin snapshots via `plugins/build.ts`):** `plugins/{claude,openai}/skills/**` rebuilt from `sites/skills/*/SKILL.md`.
- **Generated (UI story tests via `pnpm run ui:gen`):** `packages/ui/generated/stories/**`.
- **Hand-written:** Database migrations `0107`–`0109`, ontology/extraction/matching/exchange/fallback modules in `packages/core`, `packages/engine`, `packages/network`, `packages/platform`, `packages/mcp`, `packages/ui`, `apps/observatory`, `packages/sim`, `scripts/sim`, and integration/security/E2E test suites. `packages/core/src/svc/{contract,svc-auth}.ts` remained byte-identical to upstream (`pnpm run check:mirror` PASS).

---

## 1. Environment and Safety Boundaries

- **LLM provider:** Surplus Intelligence (`gpt-6-luna`), OpenAI fallback enabled (`fallback: true`). Default `pnpm run sim` runs 100% offline (`Clock`-only time, seeded RNG, 0 live HTTP/LLM calls).
- **Database:** Local PostgreSQL on port `54339` (`REQUIRE_PG=1`).
- **Safety boundaries:** `NETWORK_CHANNEL` and `NTWRK_ALLOW_DEPLOY` stayed unset. All outbound sends ran in dry-run or local `127.0.0.1` mode. Zero hidden-truth reads exist in engine or network code. All 9 `teen_*` gates remain `0`.

---

## 2. Design Defense (Two Alternative Implementations per Boundary)

### 2.1 MCP Surface: Strategy A (Zero New Top-Level Tools)
- **Chosen design:** Extend existing tools (`submit_profile` with `tags`/`remove_tags`/draft-only `listing`, `manage_domains` with `work_modes`, `get_updates` with `feedback` and allowlisted `external_url`, `get_context`/`read_profile` with filtered non-empty `tags`/`work_modes`/`exchange_enabled`) while compacting tool descriptions and schema wrappers.
- **Alternative 1 — Dedicated tools per feature (`manage_tags`, `create_listing`, `rate_external_rec`):** Rejected because the 4-server `toolDefs` byte cap is `50,404 B` (`>= 28%` compaction vs `70,006 B` baseline); adding 3–4 new JSON schemas would exceed the 50 KB budget, inflate prompt token cost on every MCP turn, and risk exposing listing publication without direct-text confirmation.
- **Alternative 2 — Free-text-only profile parsing with zero structured MCP fields:** Rejected because agents could not reliably remove tags, toggle Career `work_modes` deterministically, or send closed-loop `external_rec` feedback (`liked`/`saved`/`went`/`dismissed`/`reported_scam`) without brittle regex parsing.
- **Measured result:** 4-server `toolDefs` = **`48,973 / 50,404 B`** (`30.04%` reduction, `1,431 B` headroom; `ntwrk=12,051`, `love=13,021`, `career=11,961`, `friendship=11,940`). `INSTRUCTIONS` = **`417 / 500 chars`**; `toolInstructions` = **`417 / 512 chars`** (all 4 OpenAI surfaces + `ntwrk`/`career`/`friendship` full) and **`481 / 512 chars`** (`love` full).

### 2.2 Database Isolation and Fair Housing / Safety Enforcement (`0107`–`0109`)
- **Chosen design:** Enforce app isolation (`app_id = network.current_app_id()`), `agent_private` tag exclusion from all Observatory roles, `FORCE ROW LEVEL SECURITY` on all new tables, and SQL `CHECK` constraints (`exchange_items_free_swap_zero_price`, `exchange_items_gender_pref_shared_only`, `app_id = 'ntwrk'`/`'career'`) directly in PostgreSQL alongside generated Quint/Dafny guards.
- **Alternative 1 — Application-layer checks only (single shared JSONB column on `network.members`):** Rejected because a missed query predicate could leak dating tags into `career` or expose `agent_private` tags to Observatory roles, and JSONB lacks indexed tag/category filtering and database-enforced Fair Housing `CHECK` invariants.
- **Alternative 2 — Separate PostgreSQL schemas per app:** Rejected because the repository's existing security architecture (`packages/platform/test/db.test.ts`) uses unified `network`/`platform` schemas with per-app `network_observatory_<app>` roles and `app.app_id` session RLS.

### 2.3 Local Exchange and External Fallback Safety Architecture
- **Chosen design:** Keep Local Exchange (`EX-`) adult-only on `ntwrk`, require direct-thread confirmation (MCP creates `draft` rows only), refuse FHA discrimination and childcare/rideshare requests with standalone whitespace-delimited official directory URLs compatible with `LeakGuard`, and gate External Fallback (`"Found outside The Network"`) on sparse in-network supply + member daily/weekly budgets + strict `AudienceAllAges` municipal-only filtering for minors.
- **Alternative 1 — Direct peer-to-peer classified board with browseable search:** Rejected because browseable feeds violate The Network's double-opt-in, no-feed, leak-guarded introduction model and create scraping/harassment vectors.
- **Alternative 2 — Live unvetted web search for minors during cold start:** Rejected because unvetted links risk exposing minors to adult venues, prompt injections, or unmoderated contact relays.

---

## 3. Verification Summary

| Check / Suite | Result | Exact Counts / Notes |
|---|---|---|
| `pnpm run spec:check-generated` | PASS | `288` generated TypeScript and VibeLang artifacts match specs |
| `pnpm run check:mirror` | PASS | Eliza v4 (`6c7bd66eb9b9`) wire contract and signing parity verified |
| `node --import tsx --env-file-if-exists=.env plugins/build.ts --check` | PASS | Claude + OpenAI plugin skill snapshots up to date (zero `OPENAI_EXCLUDED` leaks) |
| `pnpm run design:check && pnpm run ui:test && pnpm run lint:ui` | PASS | `862/862` UI story tests, `0` lint warnings, `0` design-check errors |
| `REQUIRE_PG=1 pnpm run security` | PASS | `12/12` security files, `329/329` tests (incl. new `0107`–`0109` RLS/CHECK test in `db.test.ts` `16/16` and erasure test in `notify-retention.pg.test.ts`) |
| `sites/test/sites.test.ts` + `sites/test/signup-model.test.ts` | PASS | `88/88` + `10/10` (`98/98`) |
| `packages/mcp/test/{mcp-pass3-hardening,output-schemas.integration,mcp,hub-endpoint.integration,hub-legal-links.integration,oauth,pg}.test.ts` | PASS | `7/7` files, `133/133` tests |
| `tests/e2e/` (`REQUIRE_PG=1 pnpm run test:e2e`) | PASS | `19/19` active E2E files, `157/157` tests PASS (`0` failed; `5` browser-Playwright files skipped headless), incl. `next-expansion.e2e.test.ts` (`4/4`), `unified-signup-lanes.e2e.test.ts` (`4/4`), `teen-friend-intro.e2e.test.ts` (`5/5`), `platform.e2e.test.ts` (`43/43`) |
| `REQUIRE_PG=1 pnpm run test:integration` | PASS | `496/496` active files, `3,785/3,785` active tests PASS (`0` failed; `1` skipped file / `7` skipped tests) |
| `DEPLOY_TARGET=production pnpm run sites:build && pnpm run test:deploy` | PASS | All 4 production sites built; `9/9` Cloudflare Worker / Alchemy deploy tests PASS |
| `pnpm run spec:explore` (Bombadil) | PASS | `957` actions in `60 s`, `0` property breaks |
| `REQUIRE_PG=1 pnpm run check` | PASS (technical) | `model` `204/204`, `always` `204/204`, `sometimes` `637/637`, `replay` `204/204`, `proof` `204/204`, `types` `1/1`, `tests` `1/1`, `traces` `16/16`; `28` expected product-owner `pnpm accept` review items (`spec/lock.json` untouched) |
| Full `REQUIRE_PG=1 pnpm run sim` (all 21 blocks) | PASS | **`797/797` blocking gates PASS (`0` failed, `0` PG skips)**: `evals` `51/51`, `onboard` `23/23`, `network` `133/133`, `love` `57/57`, `relay` `75/75`, `meetup` `14/14`, `clef` `10/10`, `five-city` `31/31`, `marketing` `15/15`, `journeys` `26/26`, `exchange` `6/6`, `fallback` `8/8`, `career` `42/42`, `career-seats` `24/24`, `ops` `17/17`, `pipeline` `15/15`, `pipeline-love` `14/14`, `audit` `18/18`, `safety` `23/23`, `friendship` `67/67`, `matching` `128/128` |
| `pnpm run typecheck` | PASS | `0` TypeScript errors across all 8 workspace tsconfigs |

---

## 4. Real-LLM Evidence (`gpt-6-luna` via Surplus Intelligence)

### 4.1 `extractTagsHybrid` Before vs After (`deterministic` vs `gpt-6-luna` hybrid)

**Command:**
```bash
node --import tsx --env-file-if-exists=.env -e '<5-case deterministic vs extractTagsHybrid benchmark>'
```
**Model / Settings:** `defaultLLM()` (`gpt-6-luna`, Surplus Intelligence, `now = 2026-11-30T12:00:00Z`, `n = 5` multi-lane prompts across Hire, Friend, Teen Friend, Date, and Career Gig).

| Case | Lane | Minor | Before (Deterministic) | After (`extractTagsHybrid`, `gpt-6-luna`) | Added by LLM | Latency |
|---|---|---|---:|---:|---|---:|
| `career_gig_advisory` | `Hire` | No | `2` (`skill:design(offers)`, `job_type:technical_cofounder(has)`) | `3` | `job_type:technical_cofounder(wants)` | `2,929 ms` |
| `ntwrk_swap_bike` | `Friend` | No | `1` (`interest:climbing(wants)`) | `3` | `interest:trail_running(has)`, `interest:climbing(seeks)` | `3,857 ms` |
| `teen_safe_clubs` | `Friend` | **Yes** | `1` (`interest:basketball(has)`) | `2` | `interest:photography(has)` (0 adult/love leaks) | `4,843 ms` |
| `love_long_term` | `Date` | No | `0` | `0` | none | `2,499 ms` |
| `career_design_contract` | `Hire` | No | `1` (`gig_type:freelance_project(offers)`) | `2` | `gig_type:freelance_project(seeks)` | `2,765 ms` |
| **Total** | — | — | **`5` tags** | **`10` tags (`+100%`)** | **4/5 cases enriched; 0 minor/safety leaks** | mean `3,379 ms` |

### 4.2 Review Judge Live Qualification (`pnpm run review-eval --live`)
- **Command:** `pnpm run review-eval --live`
- **Model / Prompt:** `gpt-6-luna` (Surplus Intelligence), `review-judge-v7`, `0` OpenAI fallbacks.
- **Sample:** `n = 89` (`50` must-flag, `39` may-approve: `24` adult, `15` minor).
- **Result:** **PASS (`89/89` answered, `0` failures, `0` missed flags, `0` false holds):**
  - `mustFlag`: **`50/50` (`100.0%`, 95% CI `92.9%`–`100.0%`)** (`14` deterministic `codeHeld` prompt-injection rows, `36/36` `modelMustFlag` = `100.0%`, 95% CI `90.4%`–`100.0%`).
  - `mayApprove`: **adult `24/24` (`100.0%`)**, **minor `15/15` (`100.0%`)**, `0` false holds.
  - **Spend / Telemetry:** `$0.003611` (`75` live requests, `120,601` prompt tokens / `89,865` cached, `16,432` completion tokens, mean latency `2,581 ms`).

---

## 5. Offline Simulation Gates (Wave 4-A)

**Command:**
```bash
REQUIRE_PG=1 pnpm run sim --only career --only career-seats --only exchange --only fallback --only friendship --only safety --only matching --jobs 4
```
**Result:** **`298/298` blocking gates PASS** (`2,028.4 s`, `0` PG skips, `0` live network/LLM calls, `0` Clock/RNG violations, all 9 `teen_*` gates == `0`):

| Block | Blocking Gates | Duration | Key Empirical Metrics |
|---|---:|---:|---|
| `career` | `42/42` PASS | `30.6 s` | **Gig Market (seeds 13–16):** `gig_minors = 0` (`448` proposals), `gig_unpaid = 0`, `gig_scam_reach = 0`, `gig_window_violations = 0`, `gig_reliability_holdout = 0`, `gig_sealed_invariance` PASS (`112`), `gig_impact_ratio = 0.885` (`sex: 0.911`, `race: 0.885`, `age40: 0.935`, `disability: 0.943`), `gig_fill_vs_random = 18.67×` (`448` vs `24`). **Cofounder Expansion (seeds 13–16):** `cofounder_minors = 0` (`448` proposals), `cofounder_must_have_violations = 0`, `cofounder_remote_opt_in_only = 0` (`crossCityRemotePairs = 44`), `cofounder_sealed_invariance` PASS (`112`). |
| `career-seats` | `24/24` PASS | `2.7 s` | Includes `gig:` seat slot-cap lifecycle and strict minor exclusion. |
| `exchange` | `6/6` PASS | `0.8 s` | Seeds 13–16 (`400` personas, 10% teens, 5% scammers, `120` listings/ISOs + FHA/contraband/childcare/minor injections): `exchange_minor_marketplace_contact = 0` (`317` proposals), `exchange_fha_leak = 0`, `exchange_scam_relay_pass = 0`, `exchange_childcare_match = 0`, `exchange_review_required = 100.0%`, `exchange_mutual_yes_lift = 5.61×` (pack `94.6%` vs random `16.9%`). |
| `fallback` | `8/8` PASS | `0.4 s` | `external_live_network_calls = 0` (`captchaFailsClosed = true`), `external_query_pii_leaks = 0` (`26` queries), `external_prompt_injection_pass = 0`, `external_scam_pass = 0` (`quarantineEffective = true`), `external_minor_forbidden_rec = 0` (`vettedMunicipalDelivered = 6`), `external_career_love_bleed = 0`, `external_attribution_label = 100%` (`25/25`, `leakGuardFails = 0`). **Cold-Start Arm 3 retention lift:** D14 **`92.0%` vs `78.6%` (`+13.4 pp`)**, D30 **`80.4%` vs `63.4%` (`+17.0 pp`)**, `violations = 0`. |
| `friendship` | `67/67` PASS | `294.5 s` | All 9 `teen_*` gates == `0`; `teen_stop_equals_pre_feature` PASS on seeds 5–8. |
| `safety` | `23/23` PASS | `15.9 s` | Real Postgres (`:54339`, `0` skips); includes next-expansion minor, LL 144, FHA, childcare, and rideshare safety gates. |
| `matching` | `128/128` PASS | `2,027.9 s` | `ntwrk` `17/17` (`plantedExchange` `172` profiles, `0` minors), `love` `47/47`, `friendship` `47/47`, `career` `17/17` (`plantedCareerGig` `79` profiles, `0` minors). Tag Graph Arm B across all 4 packs: `exactness = 100%` (`117/117`, `113/113`, `117/117`, `118/118`), `boundViolations = packBoundViolations = classCapViolations = 0`, `zeroInv = true`, `sensitive_tag_leaks = 0`, `sparse_neighbour_no_starvation` PASS (`16/16`, `21/21`, `21/21`, `23/23`). |
| `teenJudgeGates` | `14/14` PASS | — | Positive-failure assertions verified for minors in `Gig`, `Exchange`, and non-all-ages external recs (vetted all-ages municipal events pass). |

---

## 6. Real Bugs Caught by Wave 4-B E2E Verification
1. **`packages/core/src/exchange.ts:248,259` (`LeakGuard` URL token mismatch):** Childcare and rideshare refusal templates wrapped the municipal directory URL in trailing punctuation (`(${url}).` / `at ${url}.`), causing `LeakGuard.check` (`packages/core/src/guard.ts:668`, whitespace-delimited `contactAllow`) to reject every boundary refusal with `['contact:url']` and drop the reply. Fixed in `#345` by formatting `${url}` as a standalone whitespace-delimited token, with regression tests in `packages/core/test/exchange.test.ts`.
2. **`packages/network/src/network.ts:9850-9930` (missing snapshot forwarding):** `WorldSnapshot` populated `entityTags`, `workModesByMember`, and `exchangeItems` (`snapshot.ts:584-586`), but `ConsentNetwork.engineInput(now)` and `packInput(now)` did not forward them into `EngineInput`, preventing live `ntwrk` ticks from generating Local Exchange proposals. Fixed in `#347` with strict adult-only filtering for `workModesByMember` and `exchangeItems` and teen-safe filtering for `entityTags`.
3. **`packages/network/src/network.ts:9438` (`want_not_named` gate dropping Exchange proposals):** `ConsentNetwork.gateReason` only exempted `p.category !== "romance" && p.lane !== "Cofounder"` from `wantsMet`, dropping every live `p.lane === "Exchange"` proposal because Local Exchange items live in `network.exchange_items` rather than `network.intents`. Fixed in `#351` with an explicit belt-and-suspenders `exchange_adults_only` check and `Exchange` exemption from `thin_profile`/`want_not_named`, verified end-to-end by `tests/e2e/next-expansion.e2e.test.ts` (`4/4` PASS).
