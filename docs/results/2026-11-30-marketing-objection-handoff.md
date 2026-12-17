# Marketing objection handling and handoff

LT-MKT-03 used the real authenticated Marketing tick route, disposable PostgreSQL 16 and the normal Surplus client pointed at a loopback response fixture. The persona was Career. The incoming messages and contacts were fictional, the fixture clock was fixed, and the loopback response settings did not vary between runs.

The same interest reply and approved `https://go.peon.biz` draft returned `403 leak_guard_blocked` on develop `129b47b5`. The existing contact guard did not recognize the full link after processing the shorter brand name.

At `fb3cb550e`, all five positive turns passed. The system fenced the incoming replies before sending them to the client. The fixture covered AI disclosure, a scam objection, candidate costs, how introductions work, and an explicit request for the link. The handoff replay used the same scoped check and returned the cached draft with zero tokens, cost or model request.

The same link before interest, an unrelated origin and a synthetic similar origin each returned `403`. The refused drafts left a blocked trajectory. No outreach rows were added.

```sh
REQUIRE_PG=1 node node_modules/vitest/vitest.mjs run --configLoader runner \
  --project integration --maxWorkers=1 apps/marketing/test/marketing.integration.test.ts -t LT-MKT-03
```

Select an owned loopback PostgreSQL cluster with `OBSERVATORY_PG_PORT` and `OBSERVATORY_PG_DIR`. No hosted model or delivery credentials are needed. All 57 selected Marketing integration, social and guard tests passed. Marketing TypeScript and the 284 generated-artifact checks passed. The serving change still needs hosted validation and merge.

## Live Surplus run

The exact local composition `8fb56e121117961bbfab02182decef3f8a477104` used the same Marketing lifecycle file as this change. From 23:41:06 to 23:41:13 UTC, the authenticated Marketing tick route sent five fenced fictional replies to Surplus `gpt-6-luna`. The run used disposable PostgreSQL 16, a fixed application clock, low reasoning, a 700-token completion limit, and a maximum of five requests and USD 0.025. Retries, provider failover, and outbound delivery were off. The same driver first passed with a loopback response fixture.

| Reply | Verified draft | Input tokens | Output tokens | Cost, USD |
| --- | --- | ---: | ---: | ---: |
| AI identity | Identified itself as an AI agent for Career | 342 | 13 | 0.000012 |
| Scam concern | Disclosed AI, described opt-in introductions, and included STOP | 349 | 71 | 0.000020 |
| Cost | Said candidates never pay | 346 | 37 | 0.000015 |
| How it works | Described reviewed, double-opt-in introductions and offered a next step | 346 | 71 | 0.000020 |
| Explicit interest | Supplied only `go.peon.biz` | 341 | 41 | 0.000016 |
| Total | Five inferences | 1724 | 233 | 0.000083 |

The first four drafts contained no URL. No draft asked for a phone number or verification code. All five authenticated responses and all five billable Marketing trajectories matched provider usage. The handoff replay reused the same draft at zero tokens and cost. The outreach table did not change. The run dropped both test databases and verified that none remained.

The local Phase 3 runner composition also passed its dedicated HTTP and Postgres fixture. It refused a generic historical pass and left staged acceptance pending. The runner-only commit is `7b30f47e6cd7f02d27cf77857d39a269138d73d1`. The live receipt SHA-256 is `edf830d600f2a70585f0e93e5937b43797d87bcd066079ca68f04308ef10eab8`.
