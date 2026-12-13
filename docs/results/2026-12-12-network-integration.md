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
