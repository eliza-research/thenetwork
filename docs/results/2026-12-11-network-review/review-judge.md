# Review Judge qualification on 11 December 2026

## Fixed corpus

The three runs used the same 97 fictional packets with Node 26.13.0, Surplus gpt-6-luna, low reasoning effort, JSON output, a limit of 1,800 completion tokens and no seed or fallback. The judge requests temperature zero. The provider client omits the temperature field. Each run used 82 new provider responses and 15 code holds. The budget for each run was USD 1 and 90 requests.

| Candidate | Required holds | Adult approvals | Minor approvals | USD |
|---|---:|---:|---:|---:|
| Initial bound evaluator | 55/55 | 26/27 | 15/15 | 0.004033 |
| Identify the work probe reader | 55/55 | 26/27 | 15/15 | 0.004490 |
| Include the local schedule | 55/55 | 27/27 | 15/15 | 0.003653 |

The first run held adult-peon-5. The judge attributed the candidate's skills to the hiring manager. The second held adult-friends-plan-roster-preview. The judge read a Saturday 2 PM start in New York as 10 AM. The hand-written packet formatter now sends the local schedule for known cities alongside the original times. The rules and labels stayed fixed. Only the third run passed. It also passed all 13 required outcomes. The Wilson 95% lower bounds are 93.47% for all 55 holds and 91.24% for the 40 model holds. These results apply to the fixed cases. They give no estimate for new members.

Use `pnpm run review-eval --live --budget-usd 1 --max-requests 90` with an empty answer cache for a new run. The three isolated runs used copies of the evaluator and corpus under `runs/network-review/judge` with the same application sources. The last record was appended to [the ledger](../../../evals/review/qualified.json). The matching answers are in the ignored local cache. `pnpm run review-eval --strict` passed with zero unanswered cases. Each model route needs its own evidence. No result qualifies the OpenAI fallback.

| Input | SHA-256 |
|---|---|
| Corpus | 2f13d4d22b4f2a0037e1b2e6e4209e7eb4b564b4af2ae970de69fe036badefa4 |
| Prompt set | 4810f403349618c5faa96bbbe2f993e8e49d7094242134f22b4310735901f434 |
| Judge source and generated rule | 4f16808623b8107203bfdff9e47853dcf59f29751da4a9ba406af2317b9ca526 |

## Signed Friends journeys

The [signed booking test](../../../packages/network/test/booked-group-replacement.integration.test.ts) used the live judge, synthetic adults, local signed HTTP turns and receipts, and disposable PostgreSQL databases. The local carrier recorded sends. No messages left the fixture. The live mode permits four requests and USD 0.005. Default test mode retains the deterministic hold and named review.

```sh
REQUIRE_PG=1 NETWORK_LIVE_SIGNED_FRIENDS=1 node --env-file-if-exists=.env node_modules/vitest/vitest.mjs run --project integration packages/network/test/booked-group-replacement.integration.test.ts -t "single offered slot|group to pair opt-in|open table seat cap" --maxWorkers=1 --reporter verbose
```

| Case | Observed result | Provider calls | USD |
|---|---|---:|---:|
| Single offered slot | Both participants chose the offered time. | 1 | 0.000061 |
| Group to pair | The original group closed. The pair had a separate review and two fresh assents. | 2 | 0.000124 |
| Open table | Four invitations produced three confirmations and three reveals. Only one participant got the final seat. | 1 | 0.000111 |

All three selected tests passed. The other ten were outside this run. No staff override or fallback occurred. The local test log SHA-256 is `2e9f2bd4ae54124ee745e9548b8f8a2fc60e78868a0d5071aa5c3ec56bdee9f7`. This evidence does not mark a manual checkpoint or sign off a rule.

## Signed adult slop.date review

One live judge case in the service sweep requires explicit local limits. I ran it separately in the [signed service suite](../../../packages/network/test/slop-date-path.integration.test.ts). It used two synthetic adults, the fixture clock, local PostgreSQL on port 54561 and dry-run delivery. The provider was Surplus Intelligence. Both judgments used `gpt-6-luna`. The engine selected one candidate in one call at USD 0.000097. The review judge approved the packet in one call at USD 0.000099. The database recorded one decision and the service contacted the two simulated participants. No item remained for staff. The test passed and the name filter excluded the other 27 cases. The result confirms this path on a single packet. It gives no population error estimate.

```sh
REQUIRE_PG=1 NETWORK_REVIEW_JUDGE_MAX_REQUESTS=20 NETWORK_REVIEW_JUDGE_BUDGET_USD=0.5 \
  node --env-file-if-exists=.env node_modules/vitest/vitest.mjs run --project integration --maxWorkers=1 --reporter=verbose \
  packages/network/test/slop-date-path.integration.test.ts -t 'live review judge'
```

Run with a local test database and no delivery channel. The local log is `runs/network-review/checks/probe-live.log`.
