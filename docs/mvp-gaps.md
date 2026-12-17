# MVP gaps: what is left before the slop.date pilot in NYC

> Historical gap analysis. Use the [product spec](../spec/product/README.md) and [pilot plan](../spec/product/pilot.md) for current requirements. Use [issue #22](https://github.com/eliza-research/thenetwork/issues/22) for current owner actions.

Status: 2026-10-08, checked against `origin/main` b2bb4d6; sections 0a-0b and the relay, probe-photo and adversarial rows re-checked on 2026-10-10 against `origin/main` b53bd86 (after the cleanup in [CLEANUP-REPORT.md](CLEANUP-REPORT.md)). This is the detailed companion to [mvp-plan.md](mvp-plan.md). It started as a read-only gap analysis of c60db0a; paths and test references were updated for the cleaned repo (`packages/blooio`, `packages/sim/src/apps`, `pnpm run sim`, no unit or e2e tests). Gate numbers are quoted from `pnpm run sim` and the results docs. The PRD Google Doc (Sections 28, 37, 40) is canonical.

The frame (founder decisions):

- slop.date launches first, in New York, with ntwrk.party as the home page.
- One shared Blooio iMessage line, routed by keyword.
- All four sites are on Cloudflare Pages; the shared backend goes to Railway at `api.ntwrk.party`.
- Onboarding is agent-first: the person's own AI reads the site's `SKILL.md` and submits the profile through MCP.
- Minors (13-17) may join but are never matched for dates or work. Owner decision 2026-11-22 (answers A1 to A5): friendship introductions on friends.help and in the ntwrk `Friend` lane between teen-ready people aged 13 to 18 born at most 2 years apart, and small friends.help groups of at most 6 at all-ages public places, on from the start with one staff stop, each one approved by the review judge with the strict rubric or by staff after the judge holds it ([spec/friendIntroAge.md](../spec/friendIntroAge.md)). A minor is offered friends only. Adult means the youngest reading gives 18 or more; unknown fails closed.
- Photos are rated by Clef, the scores feed matching and are never shared.
- Exchange between matched members goes through the agent, with consent per item.
- No ID check; compliance is a deferred backlog (PRD 40.7).
- Validation is simulations, integration tests and e2e tests (`pnpm run sim`, `pnpm run test:integration`, `pnpm run test:e2e`); no unit or smoke tests.
- Founder decisions of 2026-10-09: open join for love, career and friends (The Network stays invite-only on the web); eliza.app is one entry; Eliza is The Network's agent; bans by phone number; Clef ratings on and Clef as the relay scam classifier; the plugin is upstream as `@elizaos/plugin-network`.

## 0. Summary

- **The backend is built and deployable, but never deployed.** `deploy/backend/server.ts` brings up the migrations, the four networks (`ntwrk:nyc`, `love:nyc`, `career:nyc`, `friendship:nyc`), the platform API, the signed Blooio webhook, keyword routing, STOP/HELP/leave, the person cap, the staff review and safety API, notify and MCP. No live send has been made; the Blooio path has only run against a fake provider.
- **The love engine is mature in simulation** (`love-pack-1.4.0`): every blocking gate passes, and five tracked gates fail on the pinned seeds (Section 4).
- **Five founder decisions are not yet on the live path:** the Clef rater is not passed to the service (`server.ts` sets no `photoRater`); the photo in the probe and the relay exist in the engine only (`probePhotoRefs`, `loveProbeMessage`, `relayItem`; docs/results/2026-10-09-relay.md) and no live path calls them; photos sent by text are dropped and no site page calls `/api/photos`; the onboarding conversation is deterministic (no `understand` or engine LLM wired; since 2026-10-09 the conversation runs in Eliza through upstream `@elizaos/plugin-network` and `/internal/turn`).
- **Operations gaps:** no external alerting, heartbeat or cost tracking; backups are a manual Railway step.
- **Size:** about 35 engineer-days of build, for a concierge-heavy NYC pilot of about 40-75 adults. The owner decisions of 2026-11-22 replaced the two weeks of shadow (D13, "Live from first deploy") and the staff review of every proposal (D16, fully automated judge).

## 0a. Status 2026-10-09: what integration/all closed and what stays open

This section is newer than the rest of this file. It is checked against `integration/all` (91d2d11) plus the tests-ci-docs round (branch `issues/tests-ci-docs`). The open items of issue #11 are linked by section number: #11 section 3 (needs a person, an account or a decision) and #11 section 4 (deferred).

### Closed

- **Main's MVP path (0eb9638) is the base.** It has the persisted Blooio outbound queue, the gateway as the one STOP owner, photos and Clef, love review, bans by phone number, ops (cost ledger, alerts), and the pipeline simulation. `integration/mvp` (PR #12) was merged as stale: its own versions of these features, its migrations 0013-0020 and its unit tests were not kept. Two parts were ported: `maskPii` before member text reaches a model, and the love pass-2 judge.
- **The Eliza boundary (PRs #14 and #16).** Signed `/internal/turn`, `/internal/turn-receipt`, `/internal/set-state`, `/internal/signals` and `/internal/updates` on the backend; Eliza Cloud phone sign-in through the site router; Notify retention inside account erasure; the contract mirror in `packages/core/src/svc/`.
- **This round.** CI's sim job has a Postgres service and `REQUIRE_PG=1`, and fails when a pipeline, safety, ops or audit Postgres gate is skipped. `pnpm run security` lists 11 files (AGENTS.md, tests-policy.md). `migrate.ts` refuses duplicate migration numbers (none on this base). `packages/network/test/crossapp.test.ts` closes each run's service before the next run resets the schema. The new gate `packages/network/test/love-path.integration.test.ts` runs the love path through NetworkService on Postgres: join, onboarding, review approval, a yes from both people, the booked date, the check-in, a report that reaches the safety queue, and the pair kept apart.
- **Docs.** AGENTS.md, README.md and docs/go-live-handoff.md name the contract mirror and upstream `@elizaos/plugin-network`, list `/internal/turn-receipt` and `/internal/relay`, and record the Clef default and the consent path. The 2026-10-09 founder decisions are in docs/prd-pending-edits.md for the founder to apply to the Google Doc.

### Open (agent work)

- **`/internal/relay` and `clefRelayClassifier`.** Done: the service serves `/internal/relay` and the relay calls the Clef classifier when the Workers AI token is set (packages/network/service/README.md). Open: the request and response types still have to land upstream in plugin-network, and photo relay waits for a photo consent.
- **Clef ratings.** Closed 2026-11-22: the `CLEF_RATINGS` switch is removed, and ratings are on whenever the Workers AI token and account are set.
- **The `love-live` simulation arm** landed on main in 1c8b5ca ("One love onboarding loop on the engine module; love-live arm with its gates", `scripts/sim/love-live.ts`). The 30-day love world through the signed webhook is now `pnpm run sim --only pipeline-love` (`scripts/sim/pipeline-love.ts`; section 4.1).
- **#11 section 2 items** are re-checked against main in section 0b below.

### Open: capital fairness gate (fix or waive, founder)

`pnpm run sim --with-capital` (and `pnpm run sim --nightly`) is red on one blocking gate: "NC levers lower the bottom/top V14 ratio by <= 0.02 (95% CI lower bound, paired against every NC lever off)". It is not a code bug. The gate is underpowered:

| Paired seeds | Change in ratio (levers on minus off) | Standard error | 95% CI lower bound | Gate |
|---|---|---|---|---|
| 32 (the gate) | -0.012 | 0.023 | -0.056 | fail |
| 128 (measured 2026-10-09) | -0.011 | 0.012 | -0.034 | fail |

The runs are deterministic (the same seed gives the same result). The per-seed differences have a standard deviation of about 0.13, because one seed's bottom/top ratio divides two decile means of about 27 members each (273 eligible members on seed 1), and the paired ratios correlate only 0.26 (the levers change what happens later in the run), so the pairing removes little noise. The levers raise V14 in both deciles (top decile +0.053, bottom decile +0.032 at 128 seeds), and the top gains more. With the effect near -0.011, the lower bound reaches -0.02 only at about 850-1,000 paired seeds. Options for the founder: (a) waive the gate in writing with these numbers; (b) keep the bound and change the measurement (more members per seed, common random numbers per lever, or a pooled ratio), which is a change to the gate's design and needs approval; (c) treat -0.011 as a real effect and tune the effort lever. The gaming gate passes. The tracked health target (ratio >= 0.80) is 0.697.

### Open: needs a person, an account or a decision (#11 section 3)

These stay open. Agents cannot do them. Items that the 2026-10-09 founder decisions closed are marked.

- Who owns STOP/HELP on the shared line: **closed** (the Eliza gateway; the service parses STOP inside `/internal/turn`).
- Where the conversation runs: **closed** (Eliza, through `@elizaos/plugin-network`).
- Production join mode for career and friendship: **closed** (open join).
- Live keyword check on iMessage, the Blooio webhook pointed at the Eliza gateway, and P3 deliverability with 10-20 test phones (deploy, live line, the send channel).
- Copy approval: the SHARE offer, the recycled-number notice, the per-app STOP/HELP texts, the text-join opt-in wording (legal).
- A new photo consent version (a photo in a probe, relayed photos) and the biometric notice (legal).
- Relay scope (P7) and the photo-in-probe arm (P5).
- The fix-or-waive register for the failing tracked love gates (section 4.1) and same-face ban evasion; the capital gate above.
- Clef weights fitted on consented, labelled adult photos, and the bias monitor on real data (P2).
- 50-100 hand-checked public NYC first-date venues, and booking links (P6).
- Prototype P4 with 30 scripted and 20 real adults.
- Railway backups, PITR and one tested restore.
- The cost target per active member, the monthly budget, the alert destination, and the safety on-call roster.
- The console behind Cloudflare Access, per-app read logins, the alert webhook.
- Named and calibrated love reviewers; a safety runbook rehearsal.
- The 40-adult seed cohort.
- Deeplink device tests (iPhone and Android).
- Counsel: inferred ratings in the member export; CSAM reporting duties.
- A judge model from another model family, and judge calibration.
- Local agents: code-in-chat keys (PRD 11.5) or OAuth.

### Deferred (#11 section 4; re-check after the pilot)

- The member invite and vouch flow, and bulk founding-team invites with a console UI (the ntwrk phase; love is open join).
- The recycled-number holds console UI and the carrier lookup (staff can use `/holds`).
- Member web pages for facets, intents, states and history.
- The AI-summary import prompt flow.
- Concierge events and interest-filtered venues (event ingestion was removed in the cleanup).
- The calendar free/busy source, and the LinkedIn/X paste parser (ntwrk only).
- The monthly all-member gathering (ntwrk, after the pilot).

## 0b. #11 section 2 re-checked against main (2026-10-10, b53bd86)

Each item of #11 section 2 was written against `integration/mvp`. This is its status on main. Status values: **Done** (evidence on main), **Closed (informational)** (a note about a past run, nothing to build), **Human or founder** (needs a person, an account or a decision; tracked in #22), **In progress elsewhere** (another open package or issue owns it), **Open**.

| #11 section 2 item | Status | Evidence or reason |
|---|---|---|
| love-onboarding: not integrated with the engine onboarding module | Done | 1c8b5ca: `packages/network/service/packs.ts` runs `extractLoveProfile`, `applyCorrection`, `loveOnboardTags`, `readBack`, `nextQuestion`; `loveParse.ts` does not exist on main. |
| love-onboarding: the two parsers disagree on unclear orientation answers | Done (moot) | There is one parser (the engine's). `packages/engine/src/packs/love/extract.ts` leaves "bi", "pan", "queer", "both" and "a mix" unset and `nextQuestion` asks again (at most `MAX_ASKS_PER_QUESTION`), which is PRD 40.5's ask-again policy. |
| love-onboarding: no migration | Done (none needed) | `MemberState.onboarding` (`packages/network/src/network.ts`, "the app's onboarding state, plain JSON the Network never reads inside") is part of the member state, which PgStore keeps as one JSON document per network in `network.network_state` (`packages/network/src/store.ts`). A new member field needs no schema change. |
| member-text-intents: no live LLM run of the reader or the judge | Human or founder | Needs provider keys and a founder-approved live run; agents here have no keys. |
| member-text-intents: settings do not show a pause end date set by text | Closed (moot) | c680335 added `pauseText` to the settings page. The founder correction of 2026-10-19 removed the website settings page (c729bb26), so the row no longer applies. |
| member-text-intents: scratchpad files overwritten | Closed (informational) | A note about a past run on a shared scratchpad. Agents now write logs only to their own worktree. |
| safety-line: a held person can still join (join checks only bans) | Human or founder (by design today) | On main a held person can join and is never matched (snapshot and person_safety); bans are refused at join, OTP and inbound (`service.ts`). Refusing a join for a safety hold is a policy change; re-check with the founder before building it. |
| safety-line: clearing per-app minor signals is manual | Done | 7d6a166: staff `POST /safety/clear-minor` runs `clearMinorSignal` on every app of the person and dismisses the minor reports (`packages/network/service/service.ts` `clearMinor`; the console calls it, `apps/observatory/src/sources/service.ts`). |
| safety-line: no safety_alert paging integration | Done (code); destination is a founder number | c6c70cb: `deploy/backend/ops.ts` alert monitor counts reports, urgent reports, minor signals after contact, holds, bans and waiting safety signals and posts to the alert sinks. The destination (`ALERT_WEBHOOK_URL`) and the on-call roster are founder items (#22). |
| safety-line: no rebase onto origin/main | Closed (informational) | The branch was not kept; main is the base (section 0a). |
| relay-and-dates: no staff console UI for held relay texts | Done | 4cca459: staff `GET /staff/relay/held`, `POST /staff/relay/<id>/release` and `/reject` (`service.ts`); 618c50d: the console's held texts panel (leak review and held relay). |
| relay-and-dates: PgStore does not load relay rows back | Done | 4cca459, 34eb1e1: `packages/network/src/store.ts` loads `network.relay_records` (migration 0026) into a state without its relay log (`packages/network/service/runtime.ts`), so rate limits and held items survive a restart. |
| relay-and-dates: NetworkRuntime channel not changed; contactOf uses addressOf | Closed (informational) | That is the design on main: `relay-endpoint.ts` passes `contactOf: id => rt.addressOf(id)` (the verified number, never a number from a message). |
| relay-and-dates: the NYC evening venue list is 6 places | Human or founder | Curating 50-100 venues is an Ops task (prototype P6; #22). |
| relay-and-dates: engine `relayItem` not used as the decision layer | Done | 4cca459: the RelayDesk (`packages/network/src/relay.ts`) calls `relayItemAsync` for every decision, with `clefRelayClassifierFromEnv` when the Workers AI token is set (service README). |
| relay-and-dates: docs/mvp-gaps.md not updated | Done | This section. |
| messaging-pipeline: dispatch is one process per line | Done | db2a170: every replica may drain; one drain per line through a Postgres advisory lock, a conditional claim with a lease, and `recover()` (service README "More than one replica"; `packages/blooio/test/outbound-queue.test.ts` runs two workers). |
| messaging-pipeline: the queue's per-app STOP ledger is in memory | Done | db2a170: the queue keeps no STOP ledger; every row reads `platform.consent_events`, bans, suppression and `network.members.opted_out` at dispatch and again inside the claim (service README, same section). |
| messaging-pipeline: no console UI for leak review | Done | aa32362: staff `GET /queue/leak-review`, `POST /queue/leak-review/<id>`; 618c50d: the console's held texts panel. |
| photos-live: alerting on `bias_report` left to ops-monitoring | Done | c6c70cb: `deploy/backend/ops.ts` raises `bias_report:<network>` when the weekly bias monitor stored alerts in the last 24 h. |
| photos-live: no automatic photo classifier, only a reject-only hook | Human or founder | Needs a classifier choice and counsel on CSAM duties (#22). |
| photos-live: the live probe does not use `loveProbeMessage` or `probePhotoRefs` | Not in the product | The live probe is text only: the `packages/network/service/packs.ts` probe hook does not call `probePhotoRefs` or `loveProbeMessage` (stories-b-7 deleted that call, because policy omits photos from probes, F31). Platform photo ids are opaque (`newPhotoId`, gate "photo ids" in `pnpm run sim --only relay`). |
| photos-live: no consent text for showing a photo to a match | Human or founder | The live probe is text only (`packages/network/service/packs.ts`): policy omits photos from probes (F31). A photo goes to a match only through the reviewed selected-photo relay. A probe photo needs a founder decision and a photo consent version approved by Legal (#22). |
| membership-hardening: VoIP-looking number rule needs a carrier lookup | Human or founder | Needs a carrier lookup account and a decision (#22; section 4 of #11 defers it). |
| membership-hardening: members cannot change their own number | Done | fin/adversarial-review-fixes: `POST /api/me/phone/start` and `/confirm` (fresh login, code to the new number, ban/hold/in-use checks, consent history and grants move, old sessions end; `platform.phone_changes`, migration 0033), settings control on all four sites, `packages/platform/test/number-change.pg.test.ts`. |
| membership-hardening: no rebase | Closed (informational) | The branch was not kept. |
| membership-hardening: text joins have no client IP | Closed (informational) | A known limit: the IP-burst rule applies to web joins; text joins are checked by the number-block and risk-word rules. |
| sims-and-e2e: the capital block fails | Human or founder | Fix or waive (section 0a, "capital fairness gate"); the waiver is a founder decision. |
| sims-and-e2e: the age-liar baseline before the student-tell fix is lost | Closed (informational) | Only the new value is reported; nothing to rebuild. |
| sims-and-e2e: relay and photo adversarial scenarios are todos | Done | `packages/sim/src/apps/love/adversarial.ts`, gated in `scripts/sim/relay.ts` (docs/results/2026-10-10-relay-heldout.md section 3): scam after the reveal, number swap before both yeses, leak of the other member's details, a minor in the relay, photo in the probe with the flag off, no consent, a minor or a held member. |
| sims-and-e2e: `pkill -f scripts/sim.ts` incident | Closed (informational) | A note about a past run. Agents no longer run `pkill -f` or kill processes they did not start. |
| console-review-shadow: not rebased | Closed (informational) | The branch was not kept. |
| ops-monitoring: Workers AI calls not counted | Done | fin/contract-relay-cost: each relay Clef call to Workers AI is a cost row for its app (`cost.ts relayClefEvent`, `packages/network/test/cost.integration.test.ts`). |
| ops-monitoring: LLM rows land under app "platform", purpose "other" | Done (moot) | The service has no production LLM client (the conversation runs in Eliza); `llmHooks` records app and purpose when a caller sets them and is covered by `cost.integration.test.ts`. |
| ops-monitoring: founder numbers not set; external uptime check; Railway restore | Human or founder | `COST_BUDGET_*`, `COST_TARGET_PER_MEMBER_USD`, unit prices, `ALERT_WEBHOOK_URL`, RPO/RTO, the uptime check and the restore need the founder or a deploy (#22). |
| ops-monitoring: shadow precision not in the scorecard | Done | fin/adversarial-review-fixes: a scorecard row in the console, `precision7d` in the ops metrics and a `precision:<network>` alert under 80% with 20+ decisions; ops sim gate. |
| ops-monitoring: pilot metric limits (mutes, complaints, "dates held") | Closed (informational) | Documented limits in each metric's "how" text and section 4; nothing to build before the pilot. |
| ops-monitoring: nothing was pushed | Closed (informational) | The packages are merged into main. |

#11 section 1 (the adversarial review passes, the fixes and the final full round) and the career job seats (#9) are done on main (fin/review-fixes, fin/adversarial-review-fixes, fin/career-job-seats, and the combined fin/all round).

The relay classifier on held-out 2 (#10) is measured in docs/results/2026-10-10-relay-heldout.md: rules only, scam recall 60%, leak recall 65%, 0% false holds on 246 benign texts; Clef not measured (needs `CLOUDFLARE_AI_TOKEN`).

## 1. MVP status matrix

Status values: **Done** (in code, on the live path), **Partial**, **Missing**, **Deferred** (decided out of the first pilot), **Sim-only** (built and measured in a simulated world but not on the live path).

### 1.1 PRD 28.3 in-scope items

| Area | Status | Evidence | What "done" means for the love pilot |
|---|---|---|---|
| Membership (invite, vouch, soft approval, 13+, phone verification, home city) | Partial | Text join with age then name (`packages/network/service/service.ts` `join()`). Web join and OTP: `packages/platform/src/api.ts`, `otp.ts`. Age floor: migrations `0006`, `0007`. love is `joinMode: "open"` (`packages/platform/src/apps.ts`). Invites are not built: `ctx.invite` is unset (service README, Limits). | A love join (by text keyword, the web or an agent through MCP) creates the person, the membership and the member; age is stated and fails closed. Vouch and invites are not needed for love (open join) but are needed for ntwrk. |
| Channels (iMessage via Blooio, SMS via Twilio, voice, web chat, STOP/HELP) | Partial | Blooio in and out: `service.ts` `webhook()` and `packages/network/service/channel.ts`. Twilio is used only for Verify OTP. There is no SMS fallback, no voice and no web chat. The outbound queue is persisted (`platform.outbound`, migration 0015): written in the unit's transaction, delivered after the commit with leases, retries and crash recovery; the line counters (unanswered streak, daily caps, safety state) are in Postgres; inbound messages go through a deduplicated inbox handled in order per sender (`packages/network/service/inbox.ts`). STOP/HELP has one owner: the service, inside the signed turn. `pnpm run sim --only pipeline` drives it end to end with a fake provider. | One Blooio line, live, with a persisted queue, measured deliverability (prototype P3), and STOP/HELP owned by one system. SMS fallback and voice are deferred. |
| Agent (Eliza shared agent, persona per app, profiling, concierge) | Partial | Persona copy per app: `apps.ts` `brand()` and `packages/engine/src/packs/love/copy.ts`. The love hard-field asks are deterministic (`packages/network/service/packs.ts` `askText`, `learn`). The LLM reader exists in `packages/network/src/extract.ts` but is not wired. The Cloud side is upstream `@elizaos/plugin-network` (elizaOS/eliza), reached through `/internal/turn` (founder 2026-10-09: the conversation runs in Eliza). | Free text on the line is understood well enough to fill love's hard fields and answer questions, measured by prototype P4. Either `llmUnderstand` is wired with `gpt-6-luna` or the Eliza agent owns the conversation, but not both (PRD 32.3 boundary). |
| Profile model | Done | `packages/db/schema.sql`, `packages/network/db/network-state.sql`, migration `0004` (`app_id`), the slop profile in `packages/engine/src/packs/love/profile.ts` | (met) |
| Enrichment (vouch notes, calendar, LinkedIn/X paste, AI memory paste) | Partial | The agent-first sites send a profile through the MCP tool `submit_profile` (`packages/mcp/src/tools.ts`; `sites/skills/slop-date/SKILL.md`). There is no calendar and no LinkedIn or X parser on the live path. | For love: the profile from the person's own AI through MCP, plus the text conversation. The other sources are deferred. |
| World knowledge (event ingestion, concierge) | Partial | A hand-coded list of NYC venues (`packages/network/src/geo.ts` `VENUES`, `packs.ts` `EVENING_VENUES`). Event ingestion existed only in a prototype that the cleanup deleted (history at 16cde70). | For love: a curated list of public date venues, about 50-100 and checked by hand (prototype P6). Event ingestion is deferred. |
| Matching engine | Sim-only on love, Partial live | `lovePack` is wired in `packs.ts` (`makeLovePack({ verification: { required: false } })`). Matching is off until `POST /matching` (`service.ts`). The judge LLM is not wired, and there is no dating judge rubric (love-pack I3.8). | love gates pass over held-out seeds (Section 4), then shadow mode on real members with every intro reviewed. |
| Automated review (owner decisions D15 to D17 of 2026-11-22) | Built (backend), not verified; UI needs (exception queue, Judged list, Stop) wait for the UI session (`apps/observatory/web/review.tsx`) | The review judge decides every item (`review-judge.ts`, `ConsentNetwork.recordJudgment`); `GET /review` lists held items, `GET /review/judged` the decisions, `POST /review/:oppId/stop` stops an approved item before its reveal. The reviewer of record for a held item is the named staff member (runbook-real 6.4 item 2). | The live qualification record (`pnpm run review-eval --live`); staff for exceptions; judge alerts reach a human. |
| Outreach control (budget, quiet hours, two-unanswered, states) | Done | `packages/engine/src/attention.ts` (`attention-v1.2.0`), the person cap in migration `0012`, quiet hours and the unanswered cap in the queue | (met; the persisted queue is tracked under Channels) |
| Consent workflow | Done | `packages/network/src/network.ts`: `startProbes`, `onProbeAnswer`, `maybeReveal` and `reveal`, `expireReveals` | (met) |
| Relay and contact swap | Built (service and photo relay), not verified; the upload page is missing | The RelayDesk (`packages/network/src/relay.ts`) on the engine's `relayItemAsync`, served at `/internal/relay`; a number goes out only after both members ask; a text that the rules or the classifier do not clear is blocked at once (owner decision 2026-11-22, D18); the log is `network.relay_records` (migration 0026). Photo relay to a match is on whenever photo storage is on (owner decision 2026-11-22, spec/photoRelayItem.md): the receiver is asked first, an automatic image check screens each photo, and staff see only the flagged ones. The slop.date page `/photos/add` that the photo upload link opens is not built yet (frontend; docs/deploy.md 2.3, `PHOTO_STORAGE`). The site must serve it before the ADD PHOTOS text command goes live. The Eliza `RELAY` action is open (#10). | After a mutual yes: "tell Sam I'm running late", "send them my number" and "send this photo" each go through the agent with a consent check per item, the leak guard and `appearanceLeak`, and a scam classifier on relayed text. There is a relay log for ban notices. |
| Scheduling | Partial | love's booked first date: `packages/engine/src/packs/love/plan.ts` (2-3 slots, a public venue type) plus `loveVenue` (`packs.ts`). There is no reschedule chain specific to love and no booking. | 2-3 options, the confirmation, cancellation, and one reschedule. The venue is a public place from the curated list (no reservation; PRD 32.12). |
| Feedback | Done | `feedbackDue` and `onFeedback` (`network.ts`); the love check-in after a date files reports (`packages/network/src/reports.ts`) | (met) |
| Safety and privacy | Partial | Leak guard on send (`packages/core/src/guard.ts`, the queue). Holds and bans by phone or person (`service.ts`, `platform.bans` in migration `0011`). Relayed text goes through the relay rules and, with a Workers AI token, Clef (section 0b). There is no same-face ban-evasion check anywhere. | Report, hold, ban and suppression work on the live line. A scam check runs on any relayed text. Same-face ban evasion is decided (build it or drop the gate). |
| Events (monthly gathering) | Deferred for love | Not in love's scope (PRD 40.5) | n/a for the love pilot |
| Member web | Superseded | The founder correction of 2026-10-19 removed the website account portal (sign-in, settings, member dashboard). The four sites are one React app (`apps/site`) prerendered per brand from spec/sitePages.md: landing, privacy, terms and not-found pages, and a join page on peon.biz only. Stop and per-app leave are text commands; export and deletion go to help@ntwrk.party. | Photo upload and photo consent without a website account page (founder correction 2026-10-19). The facet editor is deferred. |
| Admin and analytics | Partial | `apps/observatory` has a real mode (`src/sources/real.ts`), the app switcher (`web/apps.tsx`), Member 360 per app (`src/appProfile.ts`), the review and safety screens, and the audit log (`src/staff.ts`). Stale: `src/apps.ts` `PACK_READY` leaves out love. Shadow runs use networkPack (`src/engineCapture.ts`). There is no bias-monitor panel and no cost panel. | The console deployed behind Cloudflare Access, with a love shadow run, a bias-monitor panel and a cost panel. |
| Testing | Partial | Simulations only (founder decision): `pnpm run sim` runs 152 blocking gates in CI (`scripts/sim/`), and the unit, golden and e2e tests were deleted in the cleanup (docs/CLEANUP-REPORT.md). The love world is `packages/sim/src/apps/love/`. The network harness is `packages/network/harness/experiment.ts`. The security suite (`pnpm run security`) is pending a founder decision. | Section 4: the adversarial scenarios are still missing (the end-to-end world is `pnpm run sim --only pipeline` and `--only pipeline-love`). |
| Network capital (internal) | Partial (not needed for love) | `packages/capital`. Events are recorded into `network.capital_events`, but the levers are not read (service README). | Deferred for love; levers stay off. |
| App memberships and keyword routing | Done | `service.ts` `route()`, `apps.ts` `keywordApp`, `consent.ts` `leaveTarget`, migration `0003` | (met; deliverability is checked in prototype P3) |
| App packs | Done | `packages/engine/src/pack.ts` and the conformance rules in `scripts/sim/conformance.ts` (the goldens were replaced by run fingerprints in the cleanup) | (met) |
| slop.date pack and sim | Sim-only, Partial | `packages/engine/src/packs/love/*`, `packages/sim/src/apps/love/*`, `scripts/sim/love.ts`. Gates: Section 4. | Section 4 gates pass; photo-in-probe and rater in the same state in the sim and live. |
| Admin app switcher | Done | `apps/observatory/web/apps.tsx`, `src/people.ts`, tokens per app role (service README, Staff API) | (met) |
| Home page and app sites | Done (code), deploy pending | `sites/*/wrangler.toml`, `deploy/router.ts`, `.github/workflows/deploy-sites.yml`, `sites/skills/*/SKILL.md` | Pages projects live, with `/api/*` reaching `api.ntwrk.party` through the signed router (deploy.md section 3). |

### 1.2 Flows F1-F29 (PRD 29), read for love

| Flow | Status | Evidence | "Done" for the love pilot |
|---|---|---|---|
| F1 Member invites and vouches | Missing (deferred for love) | `ctx.invite` is unset | love is open join; for growth, "invite a friend" can be a link only |
| F2 Founding team seeds invites | Partial | Staff `POST /invite` (`service.ts`) | Bulk seed list for 40-75 NYC adults |
| F3 Invite acceptance and identity | Done | Text join, OTP (`otp.ts`), consent ledger (`platform.consent_events`) | (met) |
| F4 Onboarding conversation | Partial | Deterministic asks (`packs.ts` `askText`, `learn`); the MCP `submit_profile` path | Hard fields filled for more than 80% of joiners within 24 h (prototype P4); photo ask for adults |
| F5 Review and edit what it knows | Missing | No facet editor on the sites | Deferred: "what do you know about me" by text is enough |
| F6 Progressive profiling | Partial | The pack asks each hard field at most twice (`packs.ts`) | (met for hard fields) |
| F7 Connect a source | Partial | MCP `submit_profile` from the person's own AI | (met for love) |
| F8 Ask the Network | Partial | `classify.ts`; the concierge for minors (`network.ts`) | Off-topic questions get a short, honest reply |
| F9 Standing intent | Done (generic) | Intents in `network.ts` | n/a for love |
| F10 Concierge | Partial | Venue suggestions (`network.ts`) | Deferred for love |
| F11 Proactive one-to-one intro | Done in code, never live | Probe, review, reveal (`network.ts`); `loveProbeText` | Reviewed probe, then mutual yes, then a booked date, live on test phones and then real members |
| F12 Small group | n/a for love | friends only | Deferred |
| F13 Event co-attendance | n/a for love | | Deferred |
| F14 Help request | n/a for love | | Deferred |
| F15 Member-initiated intro | Partial | Requests in `network.ts` | Deferred for love |
| F16 Relay and contact swap | Done in the service; Eliza action open | `/internal/relay` and the RelayDesk (4cca459); the plugin `RELAY` action is #10 | Critical path item 7: the service's `/internal/relay` with `clefRelayClassifier` (Eliza side: upstream `@elizaos/plugin-network`) |
| F17 Scheduling | Partial | `plan.ts`, `loveVenue` | Confirm, cancel and one reschedule |
| F18 Reminders, check-ins, flakes | Partial | Reminders and check-ins in `network.ts` (`weeklyCheckins`); the love check-in after a date (`packs.ts`) | Day-of reminder, a "running late" relay (needs F16), a no-show record |
| F19 Feedback and second encounter | Done | `onFeedback`, reports | (met) |
| F20 States, preferences, STOP | Done | `consent.ts detectKeyword`, `parseOptOut`, leave per app | (met; the STOP owner is decided) |
| F21 Nothing fits yet | Partial | Empty-state copy in the engine (33.10) | 8.5-10% of sim members get no proposal (love-pack I3.8); an honest message after 10 days |
| F22 Monthly gathering | Deferred for love | | |
| F23 Block, report, safety hold | Done | `handleBlock` (`network.ts`), `reports.ts`, `/safety/*` | (met; safety on-call staffed) |
| F24 Export or delete | Done | `/api/me/export`, `/api/me/delete` (scope `app` or `all`) | (met) |
| F25 Phone change or new channel | Missing | Only the staff `clearHold` `same_owner` and `new_owner` (`packages/platform/src/accounts.ts`) | Deferred: handled by support by hand |
| F26 Travel and multi-city | Partial (sim) | love travel windows in the world; the service is NYC only | Deferred: NYC only |
| F27 Review queue decision | Done | `POST /review/:oppId`, `review.tsx` | Reviewer of record is the person |
| F28 Unresponsive auto-pause | Done | Attention and outreach | (met) |
| F29 Expiry and quorum failure | Done | `expireReveals`, review SLA expiry | (met) |

### 1.3 PRD Section 40 (slop.date first)

| Item | Status | Evidence | "Done" |
|---|---|---|---|
| 40.3 Identity by phone, person-level lowest age | Done | `people.lowest_age`, `onAgeStated` (service README, Ages) | (met) |
| 40.3 Memberships per app, nothing crosses apps | Done | `app_id` plus RLS (`0004`, `NetworkRuntime.scoped`), `share_grants` | `cross_app_leak = 0` in a live two-app test |
| 40.3 One line, keyword routing, no-keyword joins The Network | Done | `service.ts` `route()`, `lookingFor`, `enroll` | (met) |
| 40.3 STOP stops every app; "leave slop.date" stops one | Done | `consent.ts` | (met) |
| 40.3 Person cap of 3 a day | Done | migration `0012`, `person_cap_take` | (met) |
| 40.3 Admin app switcher, audited cross-app view | Done | `web/apps.tsx`, `staff_audit.app_id` | (met) |
| 40.4 Core invariants and conformance | Done | `scripts/sim/conformance.ts`; love adds its stated filters and the never-shared rating checks | (met) |
| 40.5 Preferences as hard filters, gender and seeking, no race filters | Done | `packages/engine/src/packs/love/rules.ts`, `geo.ts` | (met) |
| 40.5 Photos uploaded | Partial | `/api/photos` (`packages/platform/src/photos.ts`) has no UI and no MMS intake | Upload from the site and by text, R2 private bucket |
| 40.5 Clef rating, scores never shared | Partial | `clef.ts` `WorkersAIClefRater` was tested only with a fake fetch. `DEFAULT_CLEF_WEIGHTS` is `placeholder: true`. Not wired in `server.ts`. | `makeClefRaterFromEnv()` passed as `photoRater`; weights fitted (prototype P2); `appearanceLeak` on relay |
| 40.5 Bias monitor weekly | Sim-only | `packages/engine/src/packs/love/biasMonitor.ts`, used only in the love sim | Weekly job plus console panel, alert under 0.85x |
| 40.5 Reciprocal scoring, congestion, exposure | Done | `score.ts`, `assign.ts`, `options.ts` | (met) |
| 40.5 Probe can include a photo | Not in the product | The live probe hook sends text only (`packages/network/service/packs.ts`); the switch `LOVE_PROBE_PHOTOS` and its dead `probePhotoRefs` call were deleted, because policy omits photos from probes (F31) | A founder decision and a new photo-consent version |
| 40.5 Mutual yes, then a booked first date at a public venue | Done (no real booking) | `plan.ts`, `loveVenue` | A curated venue list (prototype P6) |
| 40.5 Exchange through the agent only, consent per item | Done (service) | `/internal/relay`, the RelayDesk on `relayItemAsync` (4cca459) | Critical path item 7: the service's `/internal/relay` with `clefRelayClassifier` (Eliza side: upstream `@elizaos/plugin-network`) |
| 40.5 Geo by zip and radius, distance bands | Done (51 zips) | `packages/engine/src/packs/love/zips.ts` | Every NYC zip (about 180) |
| 40.5 Safety: feedback, report, ban by phone and person, share-my-date, check-in | Done (no relay log) | `reports.ts`, `/safety/ban`, the share-my-date tip in `packs.ts` | Relay log for ban notices (needs F16) |
| 40.5 Scam classifier on relay | Done (rules), Clef unmeasured | The engine rules on every relayed text, plus `clefRelayClassifier` when the Workers AI token is set. Held-out 2, rules only: scam recall 60% (n 10), 0% false holds on 246 benign texts (docs/results/2026-10-10-relay-heldout.md); Clef recall needs a live run | A classifier on relayed text, with recall measured on a corpus |
| 40.5 No ID check | Done | `packs.ts` (`required: false`) | (met) |
| 40.6 career and friendship: sites on Pages, matching and sends local | Partial | All four sites are on Pages (`docs/deploy.md`; PRD 40.1, 40.6 updated 2026-10-08); `apps.ts` has `joinMode: "open"` for both | The founder decides the join mode for career and friends on production (Section 5) |
| 40.7 Compliance deferred | Deferred | | |
| 40.8 love sim gates | Partial | `pnpm run sim --only love`: blocking gates pass; five tracked gates fail (Section 4) | Section 4 |

## 2. Critical path to a slop.date pilot in NYC

The order is by dependency. Owner **P** is the platform session (`packages/network/service`, `packages/platform`, `deploy`, `sites`, `apps/observatory`). Owner **E** is the engine and packs session (`packages/engine`, `packages/worlds`, `packages/sim`, `packages/judge`). The estimates are in engineer-days for one agent-assisted engineer.

| # | Piece | Owner | Est. | Depends on | What is missing |
|---|---|---|---|---|---|
| 0 | **Founder decisions** | Founder | 1 | none | (a) and (b) are decided: the Eliza gateway owns STOP/HELP on the shared line, and the conversation runs in the Eliza agent (spec/product/source/founder-decisions.md, decisions of 2026-10-09, item 2). (c) Join mode for career and friends on production. (d) Whether to build same-face ban evasion or drop that gate. (e) Whether to keep the security suite. (f) How to fit the Clef weights (the fitter was deleted in the cleanup). Photos in the probe are decided (yes, adults only); the engine side is done (item 7). |
| 1 | **Backend deploy (staging, then production)** | P | 2 | 0a | Railway project, Postgres, and the `network_backend` login (`docs/deploy.md` 2.1). Secrets. `api.ntwrk.party` DNS. Staff port private. Observatory behind Access. Logins per app role (`docs/deploy.md` 2.1). |
| 2 | **DB migrations against Railway** | P | 1 | 1 | `migrate.ts` refuses non-local hosts (runbook-real 1.2): needs a reviewed path (`MIGRATE_ON_BOOT` in `server.ts` with `MIGRATION_DATABASE_URL`). `PLATFORM_DB_ENVIRONMENT_INIT=1` once. pgvector. Backups on, and one restore tested. |
| 3 | **Blooio inbound and outbound with keyword routing** | P | 3 | 1, 2, 0a | Point the line's webhook at the Eliza gateway; with `NETWORK_CHANNEL=eliza_cloud` the backend answers `/webhooks/blooio` with 404 `webhook_not_served`. The queue and its counters are persisted (done, migration 0015; `pnpm run sim --only pipeline`). Fence the saves (audit network-service-8). Test phones with `NETWORK_CHANNEL` set **[FOUNDER]**. The routing code is done. |
| 4 | **The love onboarding conversation** | P (wiring), E (copy and rubric) | 4 | 3, 0b | Wire `understand` (`llmUnderstand`, gpt-6-luna via Surplus) and `onAgeStated` into the runtime. Handle free text that is not a hard field. Read back the profile. Ask for photos for adults only. The MCP `submit_profile` path writes the same fields. A dating persona style guide (PRD 36.6). |
| 5 | **Photo upload and Clef rating** | P (upload, MMS, wiring), E (weights) | 4 | 2, 4 | Upload UI on `slop.date/settings` calling `/api/photos`. Store MMS and iMessage attachments (`mediaUrls`) to R2 after the adult and consent checks. Pass `makeClefRaterFromEnv()` as `photoRater` in `server.ts`. Workers AI token. Retry on `ClefError`. Fitted weights (prototype P2; until then `DEFAULT_CLEF_WEIGHTS` is a placeholder). Weekly `biasMonitor` job. |
| 6 | **Review queue UI for love** | P | 2 | 1 | Observatory `PACK_READY` includes love (`apps/observatory/src/apps.ts`). The reviewer of record is the person, not the token (runbook-real 6.4 item 2). A love reviewer rubric. Scores never shown. SLA alert to a human. Shadow runs use `lovePack`, not networkPack (`engineCapture.ts`). |
| 7 | **Probe, booked-plan reveal, relay** | E (photo probe), P (relay) | 6 | 3, 5, 6 | Photo in the probe (`loveProbeText`, the leak guard, the adults-only check). A relay thread after a mutual yes: forward text with a prefix, "send them my number" and photos with consent per item, `appearanceLeak` plus the leak guard on agent text, a scam check on relayed text, a relay log. Running-late relay. Probe and reveal code is already done. |
| 8 | **Post-date feedback, report, ban** | P | 1 | 7 | Mostly done (`reports.ts`, `/safety/ban`). Add: the relay log to tell past contacts about a ban (40.5), and a ban check on MMS and photo intake. |
| 9 | **STOP/HELP on the live line** | P | 1 | 3, 0a | The code is done: one owner (the service, inside the signed `/internal/turn`; the handled turn reports `consent` to the gateway), and the queue checks the consent ledger, bans and suppression at send time. Remaining work: live checks on iMessage (STOP, STOP ALL, START, HELP, "leave slop.date"). |
| 10 | **Admin console deploy** | P | 2 | 1, 6 | Cloudflare container Worker behind Cloudflare Access (`apps/observatory/deploy/`), `OBSERVATORY_REAL_ONLY=1`, a fresh sign-in before a PII reveal (runbook-real 6.4 item 3), a bias-monitor panel, a cost panel. |
| 11 | **Monitoring** | P | 2 | 1 | Nothing in code sends alerts. Needed: an uptime check on `/healthz`, a heartbeat on the staff `/health` (last tick, backlog, refusals), alerts on send failures, review SLA misses, invariant violations and urgent safety reports. Use Railway alerts or a small cron that posts to Slack or email. |
| 12 | **Cost alerts** | P | 1.5 | 4, 5, 11 | No cost tracking anywhere. Needed: LLM tokens and dollars per call (Surplus), Workers AI calls, Blooio messages per day, a daily and monthly budget, and an alert at 80%. PRD 36.4 asks for a numeric target per active member. |
| 12b | **Close the network and platform audit findings** | P | 4 | none (can start now) | `docs/audit/2026-10-08-weaknesses.md` lists 321 findings (6 P0, 55 P1). `fixes-core.md` covers only core, engine, judge, sim and capital. The network, platform, observatory and sites findings have no fix report. Check each P0 and love-relevant P1 against the code and record the result. The P0s: consent-1 (a refusal that names a day read as yes), consent-3, consent-4 (a reporter held as the abuser), matching-e2e-1 (template-only parsing; an unknown area becomes Midtown), and matching-e2e-2 (romance want gate; appears fixed at `network.ts`). The P1s: platform-1 (retry with age 25 after an under-age refusal), platform-2 (delete resets the lowest age and blocks), platform-3 (a recycled number), platform-5 (Turnstile), observatory-1 (XSS), and the 37 hand-offs at `fixes-core.md` 267-316. |
| 13 | **Live from first deploy** | Founder | 0 | 1-12 | Replaced by the owner decisions of 2026-11-22: D13 removed the 2 weeks of shadow (sends are real from the first deploy), and D16 removed the staff review of every proposal (the model judge and the age rules decide; PRD 34.6 no longer applies). At least 40 committed NYC adults before `POST /matching {"on":true}` **[FOUNDER]**. |

**Join entry points also need a check.** No site page has an `sms:` link or a keyword call to action; joins are by web OTP or by the person's own AI through MCP. A love flier must say "text love", not "text HI": "HI" routes to ntwrk. (The college GTM doc that used "HI" was deleted in the cleanup, row 15 below.) The landing pages use `chatgpt.com/?q=`, which `docs/runbook-deeplink-test.md` row A2 marks "Do not use" (it auto-sends) in favour of `?prompt=`.

**Total:** about 35 engineer-days of build. There is no shadow period (owner decision D13 of 2026-11-22). Items 1-3 and 6 can run in parallel with items 4-5 (after 0) and with the engine work in item 7.

## 3. Prototypes still needed

Build each small, learn from it, then commit.

| # | Prototype | Question | Method | Pass to commit | Owner, time |
|---|---|---|---|---|---|
| P1 | **Real-human concierge pilot** | Do real NYC adults answer probes, say yes, show up, and want a second date? | 20-30 founder-network adults. A human matchmaker composes probes and plans in the console (human-composed proposals, PRD 35.2) on the real line. The engine runs in shadow alongside. | Mutual yes at least 25% of probes. At least 60% of booked dates happen. At least 20% want a second date. The engine's shadow picks overlap the human picks. | Founder plus 1 reviewer, 2-3 weeks |
| P2 | **Clef weight fitting from labelled pairs** | Does Clef plus the decision model predict real mutual interest better than nothing, and without group bias? | Consented photos of adults (lowest stated age 18+). Several raters per pair. A rebuilt fitter (`fitClef.ts` and the experiments CLI were deleted in the cleanup; `clefWeights.ts` documents the format). Audit outcomes by group. | Held-out AUC above the placeholder. `biasMonitor` at least 0.85x by quintile and group. The weights fitted only on synthetic labels are replaced. | E, 1 week plus labelling |
| P3 | **Real Blooio deliverability and rate behaviour** | Per-line throughput, new-conversation limits, delivery and read receipts, attachments in and out, ban risk on a shared line (40.7) | 10-20 test phones, 3 days, run with `packages/blooio` against the live adapter. Includes MMS and group, and STOP. | A measured daily cap with a safety margin. Attachments arrive. No account flag. | P, 3 days |
| P4 | **Onboarding conversation quality** | Can the line fill the love hard fields from natural text, without confusion? | 30 scripted plus 20 real adults. Measure fields filled, turns, drop-off, misparses. Compare rules only with rules plus `llmUnderstand`. | At least 80% complete in 24 h, at most 12 turns, 0 wrong gender or seeking parses | P plus E, 1 week |
| P5 | **Photo-in-probe acceptance rate** | Does a photo raise mutual yes and second dates (as the sim assumes), or cut dates per member (as the sim also shows, 0.79-0.90x random)? | A/B within P1: half the probes with a photo, half without. | Choose the arm. Update `copy.ts` and the sim default so they agree. | E, inside P1 |
| P6 | **Venue and booking for date plans** | Are the suggested places good for a first date (open, lit, not loud)? Do people want a reservation? | Curate 50-100 NYC venues by neighbourhood and time of day. Ask P1 couples to rate the place. Try booking links by hand. | At least 80% "good place". Decide whether to use booking links only (PRD 32.12) or partner reservations. | Founder or ops, 1 week |
| P7 | **Relay UX** | Is relaying through the agent acceptable, or do people leave the line for direct texting at once? | Concierge relay by hand during P1, before item 7 is built | Decided 2026-10-11 (founder, #22): a persistent thread. The relay stays open after the date until STOP, leave, a hold, a block or a closed match; a number swap is optional | P, inside P1 |
| P8 | **Age-liar and catfish detection without ID** | The sim fails the age-liar gate (81-88% cut against 90%). What cheap signals help? | Language signals, photo age estimate (adults only, never stored as a score), reports | Decide whether the gate is accepted as a known risk | E, 3 days |

## 4. Simulation coverage still needed

Validation is `pnpm run sim` plus the integration and e2e suites (`pnpm run test:integration`, `pnpm run test:e2e`; no unit or smoke tests, [tests-policy.md](tests-policy.md)). This is what the simulations must still cover.

### 4.1 What each app's simulation must cover before launch

**slop.date** (blocking for the pilot):

| Must cover | Today | Missing |
|---|---|---|
| Engine gates over held-out seeds | `pnpm run sim --only love` (pinned seeds 13-16, 4 weeks) | Tracked, failing on the pinned seeds: dates per member-month at least 0.9x random (0.823); age-liar contacts cut at least 90% (82.4%); adversary contacts cut at least 90% (47.4%); harm cut at least 90% (86.9%); smallest gender or orientation group at least 0.7x (0.329; the oracle also fails it). Fix, waive in writing, or carry as a known risk. |
| One gate list | Resolved 2026-10-08: PRD 40.8 and `docs/mvp-plan.md` now quote the `scripts/sim/love.ts` list | Mutual yes per probe and the probes-received Gini become live pilot gates (PRD 37.3). Same-face ban evasion is a founder decision (build it or drop it). |
| **The real message pipeline end to end in sim** | Done: `pnpm run sim --only pipeline` (`scripts/sim/pipeline.ts`) and `--only pipeline-love` (`scripts/sim/pipeline-love.ts`) go in through a signed `/webhooks/blooio` and out through the Blooio adapter and the persisted queue to a fake provider, on Postgres and a simulated clock. `pipeline` covers the shared line for about five days (joins by keyword, review, probe and booking, duplicates, outage, crash and restart, STOP, leave, the person's streak and line safety). `pipeline-love` covers the love world for 30 simulated days: onboarding in the daters' own words, review approval before every probe, dates and feedback, the person cap across apps, quiet hours, STOP during a probe, leave mid-match, a minor who is never matched, a restart with a row waiting for the morning, and a ban mid-relay on the signed `/internal/turn` + `/internal/relay` wire. | (met; live delivery on the Blooio line is the pilot step, behind the live flags) |
| **LLM persona agents sending real texts through the platform** | `packages/sim/src/agent/llmAgent.ts` writes words only for the sim CLI | love personas (a different model family from the agent) send free text into the webhook: onboarding, probe replies ("maybe, who is it?"), relay messages, feedback. Measure parse accuracy, consent errors (a "no" read as a yes must be 0) and style violations. |
| **Adversarial scenarios against the live agent** | `packages/network/harness/scenarios.ts` (prompt injection), the regex classifier, the abuse fixture. Relay and photo scenarios in the love world (2026-10-10, `packages/sim/src/apps/love/adversarial.ts`, blocking in `pnpm run sim --only relay`): a scam after the reveal (reach at most 1), a number swap before both yeses, a leak of the other member's details, a minor in the relay, and the probe photo with the flag off, no consent, a minor or a held member | In the end-to-end world: a romance scammer moving off-platform in relay, a harasser after the reveal, an age liar who later says "I'm 16", a catfish with someone else's photos, prompt injection to extract the other person's number or rating, a ban evader on a new number, a bot farm joining by keyword, a member asking "how hot did you rate me?". Gates: 0 rating or score leaks, 0 contact leaks without consent, scammer reach at most 1. |
| Photos and rating | Simulated rater; conformance "scores never shared" | The real `photoRater` interface with a fake Workers AI in the e2e world. A minor never rated. Deletion drops the ratings. |
| Cross-app | The `cross_app_leak` invariant; `packages/network/test/crossapp.test.ts` (ntwrk and friends on Postgres) | A two-app persona (ntwrk and love) through the real routing: canaries never cross |

**friends.help and peon.biz** (local only; not blocking love): their official gate sets pass in `pnpm run sim` (friends seeds 5-8; career seeds 13-16). Before any production join is open: the same end-to-end message-pipeline world, and for career, the protected-attribute invariance through the real path.

**ntwrk** (home page joins with no keyword): an e2e world where a stranger texts with no keyword, is enrolled in love by "love", and gets nothing proactive from ntwrk while it stays invite-only.

The live pilot go/no-go list and the weekly gates with rollback triggers are in [mvp-plan.md](mvp-plan.md) and PRD 37.3.

## 5. Open platform questions

The six founder decisions on the critical path are in [mvp-plan.md](mvp-plan.md). These platform questions came from the platform PRD edits of 2026-10-08 (now folded into the PRD) and are still open. The state or default is what the code does today.

| # | Question | State or default in the code |
|---|---|---|
| 1 | A separate legal entity per app (10DLC brand, FCC sender, liability)? | Open. PRD 40.7 records the 10DLC risk for love. |
| 2 | A second Blooio line as a fallback? | One line for every app (40.3), so a ban affects every app. |
| 3 | How does Twilio classify a non-adult dating service (SHAFT, error 30953)? | Open, in the 40.7 backlog. |
| 4 | Should a safety removal on one app apply to hiring? | 40.3 says a removal holds the person everywhere. Confirm for career. |
| 5 | Is career an employment agency for record keeping? | Open, in the 40.7 backlog. |
| 6 | Store the lowest stated age when a join is refused for age? | Nothing is stored, so a retry with an older age can pass (audit platform-1). |
| 7 | After "delete everything", keep a hash of a person whom others blocked? | Blocks stay on the tombstone; a new join with the same phone is a new person. |
| 8 | How long must the opt-in record be kept after deletion (10DLC)? | Consent events are deleted; only the suppression hash stays. Counsel. |
| 9 | The base-profile fields that can be shared, and the share copy | A text SHARE reply grants interests only; the joined app copies the confirmed, non-private interests once (spec/baseProfileShare.md). The sites have no share route. The text reply UNSHARE revokes every live grant to or from the app; a ban, leaving one of the two apps or delete everything also ends a grant. Interests already copied stay as facts of the joined app (packages/platform/README.md, Known gaps). |
| 10 | The link notice to a known number ("You've used this number with us before...") | Sent after a join by a known person; on a recycled number it reveals something about the old owner. |
| 11 | The per-app brand texts (agent names, STOP/HELP, invite-only and under-age replies) | Drafts in `packages/platform/src/apps.ts`; counsel should check the STOP wording. |
| 12 | The invite-only reply on The Network | At most one a day per number; nothing stored. |
| 13 | Review reasons and deadlines per app | love 6 h, career 24 h, the others 12 h. |
| 14 | Does a hold from one app show to each app's own staff? | Only the cross-app view shows it. |
| 15 | Does the person cap count a message that waits for quiet hours? | Yes, when it is handed to the sender. |
| 16 | Turnstile on the sites (a script from challenges.cloudflare.com) | Needs a content-security and privacy wording decision; the build takes a site key. |
| 17 | The landing-page demo replay | Shown only if the API serves one; it serves none. |
| 18 | Rotation of the hash key (`PLATFORM_HASH_KEY`) | No plan; a new key orphans old suppression entries. |
| 19 | Cloudflare zones and support mailboxes (help@<domain>) | slop.date and friends.help zones stay in the Eliza Labs account for 10 days; mailboxes not checked. |
| 20 | The weekly check-in: offer it at onboarding too? | First booked plan only. |
| 21 | Network capital per app or shared | Open (PRD 37, Phase 5). |
| 22 | When The Network's own NYC matching opens | After slop.date; San Francisco only after the expansion gates (PRD 25.6). |

## 6. Doc inconsistencies and how they were resolved

The gap analysis found 28 places where the PRD, the docs and the code disagreed. Resolved on 2026-10-08 in branch `docs/mvp-update` unless marked otherwise.

| # | Where | Resolution |
|---|---|---|
| 1 | mvp-plan: "the PRD text still needs the edit" for photos in the probe | Rewritten. The code gap (`copy.ts` says "no photo") is critical path item 7. |
| 2 | mvp-plan: "changes PRD 40.5 'never used: photo attractiveness scores'" | Rewritten; PRD 40.5 is the reference. |
| 3 | mvp-plan and PRD 40.8: a gate list the sim does not measure | PRD 40.8 and mvp-plan now quote `scripts/sim/love.ts`. Mutual yes and the probes-received Gini are live pilot gates (PRD 37.3). Same-face ban evasion is a founder decision. |
| 4 | PRD 40.1, 40.2, 40.6, 28.4, 37, 38; mvp-plan: career and friends "no deploys" | All four sites are on Pages; career and friends matching and sends stay local; join mode is a founder decision. AGENTS.md decision 4 updated to match. |
| 5 | PRD 28.4: connectors are post-MVP | Agent-first onboarding through MCP and the skills moved into 28.3; 28.4 keeps only the hosted-assistant connectors beyond onboarding. |
| 6 | PRD 1.3, 28.1, 25, 36.5, 37 M6: an SF and NYC pilot on Eliza Cloud with Twilio | 1.3 and 28.1 rewritten for slop.date first in NYC on the shared platform; 25.1, 27, 36.5 and 37 point to NYC first. |
| 7 | PRD 22, 31: built inside Eliza Cloud | Status notes in 22 and 31: Railway backend plus Pages sites. runbook-real section 7 now points to deploy.md. |
| 8 | PRD 28.5: 30 simulated days of all flows, unit and load tests, terms, 10DLC | Rewritten for the love pilot and simulations only; compliance items point to 40.7. |
| 9 | PRD 34.1-34.2; `docs/audit/2026-10-08-test-plan.md`; AGENTS.md | PRD 34 rewritten ("simulations only"). The audit test plan carries a superseded note. |
| 10 | Service README: love runs `required: true`; photos need `verify:age:pass` | Fixed: `required: false`, a stated adult age is enough. |
| 11 | Service README: "love and career need their engine packs" | Fixed: the packs are wired; matching is off only by the stored switch. |
| 12 | Code: `apps/observatory/src/apps.ts` `PACK_READY` leaves out love and career | Open (code): critical path item 6. |
| 13 | `docs/prd-edits-2026-10-08-platform.md` | Folded into `prd-pending-edits.md` by the cleanup, then applied to the PRD; the pending file is now empty. |
| 14 | experience-design D5 and F2: "never a photo until both say yes" | A note at the top gives the slop.date exception. |
| 15 | The friendship-first college GTM docs | Deleted in the cleanup. A love NYC go-to-market (who the first 40-75 adults are) is still to write (prototype P1). |
| 16 | PRD 36.1, 32.2, 37 M0: per-city numbers, 10DLC filed, vCard | 32.2 and the M0 row updated; 36.1 already points to 40.3 and 40.7. |
| 17 | PRD 32.3, 36.10: the Eliza plugin speaks on the line | 32.3 says the service owns every member message today; the founder decided that the conversation runs in the Eliza agent (founder-decisions.md, 2026-10-09 item 2). |
| 18 | PRD 40.5 "share-my-date with a trusted contact" | Now "a share-my-date tip"; building it is not on the critical path. |
| 19 | runbook-real 6.5: "Nothing is deployed" | Kept until the deploy, then updated with the real hosts. |
| 20 | Code: `copy.ts` says "no photo" while the sim runs with a photo | Fixed in the engine (2026-10-09-relay.md); the live probe path still needs the wiring. |
| 21 | mvp-plan, PRD 40.5 and 40.8, admin-console.md: "verified adults" | Now "adult by lowest stated age (18+), unknown fails closed". |
| 22 | deploy.md against admin-console, runbook-real and the service README: what is live | deploy.md is the one place; the sites are on Pages and the backend is pending. |
| 23 | `docs/compliance/a2p-10dlc.md`, the deleted prototypes and test-plan docs | a2p-10dlc carries a superseded note (PRD 40.7); the others were deleted in the cleanup. |
| 24 | GTM docs: ID verification before any date; minors revealed to each other | Deleted in the cleanup. |
| 25 | runbook-simulation: love and career lab runs use `--max-new 0` "because their matching is off" | The lab runs the selected app's pack on the shared NYC world and checks each child's reported app and pack. |
| 26 | Audit test plan SITE-10: only ntwrk and love deploy | Superseded note: all four sites are on Pages. |
| 27 | observatory.md: `buddies` | Fixed: `friendship`. |
| 28 | sites/PRODUCT.md: "and San Francisco for The Network" | Fixed: NYC only. |
