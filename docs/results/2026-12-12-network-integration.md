# Network review integration on December 12

This pass applies the [December 11 findings](2026-12-11-network-review.md) to develop and checks the points where later changes touch the same rule. It uses Node 26.13.0, synthetic data and dry delivery. The [browser evidence](https://github.com/lalalune/thenetwork-license-work/tree/2e8c206092a8fb6dd066487d6e2213624efb495f) covers the original review. It includes screenshots and recordings from local sessions. The captures predate integration.

## Current judge qualification

The review code combines the original 97-case qualification with the newer frontier route, capacity and city shard rules. That changed the digest of the generated rule module. The December 11 receipt correctly failed for this version. The local test fixtures also still expected a legacy record with no provider or corpus binding to qualify. The updated tests check the real ledger row and refuse absent or changed bindings. The signed Friends journey link still points to the original [signed journeys](2026-12-11-network-review/review-judge.md#signed-friends-journeys). The new evaluation below is a separate run.

Run `pnpm run review-eval --live --budget-usd 1 --max-requests 90` with an empty answer cache and the Surplus key. The integration run used the same evaluator directly under Node with only the required provider key. It used the fixed fictional corpus, no random seed, the v9 prompts, gpt-6-luna, low reasoning, JSON output, the 1,800 token completion limit, and no provider fallback. The evaluator wrote the receipt in [qualified.json](../../evals/review/qualified.json). It did not write to a member database.

| Result | Count |
| --- | ---: |
| Code holds before model calls | 15 |
| Required model holds | 40 of 40 |
| Total required holds | 55 of 55 |
| Adult approvals | 27 of 27 |
| Minor approvals | 15 of 15 |
| Live requests | 82 |
| Answer cache hits, errors and fallbacks | 0 |
| Run cost in USD | 0.003441 |

The recorded 95% intervals are 93.47% to 100% for all mandatory holds and 91.24% to 100% for the model holds. These results apply to the reviewed corpus. They cannot estimate the frequency of unsafe contacts in production.

- The corpus SHA-256 is `2f13d4d22b4f2a0037e1b2e6e4209e7eb4b564b4af2ae970de69fe036badefa4`.
- The prompt set SHA-256 is `4810f403349618c5faa96bbbe2f993e8e49d7094242134f22b4310735901f434`.
- The judge code SHA-256 is `9a7a99f04dd1714546a2a252d700990949a47d8ba4c605cf97bd811f9f5da441`.

## Integration findings

| Path | Reproduction and failure | Correction and acceptance condition |
| --- | --- | --- |
| Teen friendship | A missing or failed check admitted a participant. A restart could lose an age rejection. | Check each seat, host and alternate on the introducing app. Keep a failure across linked apps and restart. Test the positive two-pass booking as well as refusals. |
| Proposal closure | A local plan could leave an acceptor waiting after expiry. | Release only contacted acceptors when allowed. Keep the reason for safety actions and blocks private. |
| Payout limits | With $485 approved and $10 pending, the read returned only $10. A new $10 request could pass. | Serialize the read and write for this worker. Count $495 before the new request. The unverified request must stop. Two simultaneous approvals cannot spend the same allowance. |
| Day receipts | A second worker could repeat an earlier 50-cent payment. | Check the persisted receipt before a payment. The replay paid zero. |
| Training data | A later safety hold left two contributors in a manifest with only one eligible person. | Recheck each person and key at read time. The replay returns one eligible contributor. |
| Trace storage | Multiple chunks lost attribution when the first span had no person. A single page could omit later chunks. | Retain the resolved adult for a single-person trace. Redact minor or mixed identities and read all 1,001 chunks. |
| Mail replies | Outlook web headers and carbon copies left quoted material after a reply. | Strip the original message, forwarded sections and supported header blocks at the shared input boundary. Preserve the actual reply. |
| Posting intake | Older examples used missing job levels even though publication requires a level. | State the level when the test needs a complete role. Keep the missing-level question when the user has omitted it. |
| Emulator evidence | Hash refresh found two verified contracts with changed files. | The tool cleared old receipts for Luma and Turnstile. The integration manifest showed 21 verified, 54 unverified and zero stale entries. |

## Reproduction

Use a local PostgreSQL instance on port 54339 for database suites. Keep delivery in dry mode. The age and closure replay on the safety branch changed six failures in 106 cases to 106 passes. The first signed HTTP run had one 502 at browser signup. The unchanged flow with added error diagnostics passed all seven on replay. The cause of the first response is unresolved. These local flows used a deterministic review stand-in.

```sh
REQUIRE_PG=1 pnpm exec vitest run packages/engine/test/teen-friend-age.integration.test.ts packages/network/test/partial-acceptance-expiry.integration.test.ts packages/network/test/teen-friend-intro.integration.test.ts tests/qa/safety-age-stories.qa.test.ts
REQUIRE_PG=1 pnpm exec vitest run --project e2e tests/e2e/teen-friend-intro.e2e.test.ts
pnpm run spec:check-generated
```

The last command checked 300 generated TypeScript and VibeLang artifacts on each of the safety and product branches. The tests, service adapters and prose are hand-written. The spec tool publishes the executable rules and compiled shells. The simulator and live corpus measure different paths.

The combined replay below passed 153 tests in seven files. The earlier runs caught a duplicate import, lost Outlook quote handling and three stale Friends qualification cases. A separate attempt stopped at the NYC pair test's local preflight. The final replay used the same preflight and timeouts. It also covered START on a dedicated line after a member disabled a domain.

```sh
REQUIRE_PG=1 pnpm exec vitest run --maxWorkers=1 --no-isolate \
  packages/core/test/optout-never-text.test.ts packages/corporation/test/treasury-identity-trim.test.ts \
  packages/notify/test/scheduler-plan-holds.test.ts scripts/vibestack-emulate.test.ts \
  scripts/live-test/live-test.test.ts apps/marketing/test/inbound-classifier-webhooks.integration.test.ts \
  packages/platform/test/member-domains.test.ts
```

## December 13 follow-up

This pass used Node 26.13.0 and pnpm 10.24.0. It used synthetic members, a simulated clock, local message delivery and redacted service captures. No member received a message. The offline journey run uses a deterministic judge. The live qualification above used the model on the synthetic corpus.

### Teen friendship and review

The owner requires a current confirmed age pass for everyone in an introduction that includes a minor. An exact birth date alone cannot qualify a member. The 18-year-old peer, a host and an alternate must also qualify. A failure on either app pauses teen introductions until the failed check passes. Single-player help remains available. The narrower closure rule releases eligible accepted members on ordinary system and partial proposals or requester cancellation. It keeps safety reports and blocks private.

The offline journey suite reported two violations. In both cases the suite expected a valid introduction but supplied only dates of birth. The transcript showed a private concierge reply and no proposal. The corrected fixture assigns each member to the app under test and records a confirmed pass for the positive controls. The negative control withholds a peer pass and checks both the absence of a probe and the absence of a proposal. The staff stop and restart checks run separately.

| Check | Before | After |
| --- | --- | --- |
| Journey gates on both review branches, seed 42, 28 personas, 12 traces | 14 of 15, two missing introductions | 15 of 15, zero teen violations |
| Eligible 17-year-old and 18-year-old | No probe | Two probes, two yes replies and an all-ages booking |
| Peer lacks a pass | No independent control in this trace | No probe and no open opportunity |
| Review desk after remount | Old queue answer witness missed in 20,000 samples of up to 30 steps | Witness reached. Four models passed with zero failures |

The review desk now samples two existing actions more often when a remount or a delayed reply is possible. The deterministic test also checks the witness predicate. The safety invariant still runs separately. Three unchanged models used cached results. These are bounded checks. The spec acceptance command separately checked the rule proofs and traces. Reading the generated review ledger after approval found 214 application specs, zero pending entries, zero pending contracts, zero removed specs awaiting review and zero unproved entries.

### Integration checks

| Surface | Failure | Change and result |
| --- | --- | --- |
| Four public sites | A production-mode CI build without a public challenge key failed for all four brands. | The CI build uses the existing test site key. The production build still refuses a missing key. All four sites built and all 11 router tests passed. |
| Venue deal creation | A stale test expected the service to normalize a fabricated live deal. The service returned 400. | The test checks the error code and an empty store, then confirms that a valid offer creates an unverified prospect. All 55 marketing tests in the three affected files passed. |
| Mock services | Changes to the shared operations module invalidated two product receipts. | Both saved Luma routes and the Turnstile route replayed against loopback. The registry has 23 verified, 52 unverified and zero stale services. All 25 contract tests passed. This checks the saved response shapes only. |
| Types | The integrated code contained mismatched test fixtures and duplicate imports. | All nine typecheck tasks passed on the safety and product branches. |

### Commands

Run the checks with local Postgres on port 54339 and live messaging disabled. Do not supply provider keys to the offline suite.

```sh
pnpm run journey-eval --offline --json runs/teen-journeys.json
pnpm run quint:check --jobs 4 --cache engine_rules join_age review_desk safety_trust
pnpm run typecheck
DEPLOY_TARGET=production TURNSTILE_SITE_KEY=1x00000000000000000000AA MCP_URL='https://{domain}/mcp' node --import tsx sites/sites.ts
pnpm exec vitest run --config deploy/vitest.config.ts
REQUIRE_PG=1 pnpm exec vitest run --maxWorkers=2 apps/marketing/test/audit-pass2-regressions.test.ts apps/marketing/test/gtm-growth-upgrades.test.ts apps/marketing/test/store-parity.integration.test.ts
pnpm exec vitest run test/twins/contract.test.ts
```

The publishing branches also contain separate follow-up changes to the meeting, payment, hiring, message, and mock-service paths. Their pull requests record their specific before and after results. Passing a focused test does not establish full release readiness.

### Review of the combined changes

The first 95 contributions in this combined group passed 269 tests in 94 files before the maintainer merged each reviewed head. The resulting develop commit was `f8d8ee043`. Its tree matched the local candidate. The product merge preserved both sets of rules in six files. The Partiful intake accepts shared event links and keeps a canonical event URL. The Unicode digit reader and the age evidence import both remain in the age policy. An opt-out by email remains an opt-out when a member spells the requested time. The treasury uses the clock for cooldowns, mission payout requires the active proof, and automatic model keys must be free and current.

The integrated product candidate at `0e4f41e2f` has the same tree as the local replay. The first replay passed 276 tests in 96 files. A second pass included the full set of affected corporation tests and three core suites. It passed 82 tests in 18 files. Some cases overlap.

The first combined branch replay passed 785 of 786 cases. A settlement fixture put shift completion on the review call. A reviewer cannot supply completion evidence on the worker’s behalf. The corrected fixture records completion when the proof is submitted. The same replay then passed 786 of 786 cases across 76 files. This was a local combination of the reviewed branches. It does not indicate that GitHub has merged them.

The product branch now also includes the dispatch and mock-service updates in #3356 and #3367. Resolve those pull requests and #3326 before merging this branch. On the product branch the 18 dispatch and mock-service suites passed all 160 cases. The manifest was refreshed from saved loopback captures after combining the mock operations.

The 13-file security run on the prior product revision passed 474 of 475 tests. The Local Exchange opt-out test exceeded its 60-second timeout. The same test passed alone in 33.445 seconds with its original time limit. That replay proves the individual path. A single clean full-suite run is still outstanding.
