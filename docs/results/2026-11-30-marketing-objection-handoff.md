# Marketing objection handling and handoff

LT-MKT-03 used the real authenticated Marketing tick route, disposable PostgreSQL 16 and the normal Surplus client pointed at a loopback response fixture. The persona was Peon. The incoming messages and contacts were fictional, the fixture clock was fixed, and the loopback response settings did not vary between runs.

The same interest reply and approved `https://go.peon.biz` draft returned `403 leak_guard_blocked` on develop `129b47b5`. The existing contact guard did not recognize the full link after processing the shorter brand name.

At `fb3cb550e`, all five positive turns passed. The system fenced the incoming replies before sending them to the client. The fixture covered AI disclosure, a scam objection, candidate costs, how introductions work, and an explicit request for the link. The handoff replay used the same scoped check and returned the cached draft with zero tokens, cost or model request.

The same link before interest, an unrelated origin and a synthetic similar origin each returned `403`. The refused drafts left a blocked trajectory. No outreach rows were added.

```sh
REQUIRE_PG=1 node node_modules/vitest/vitest.mjs run --configLoader runner \
  --project integration --maxWorkers=1 apps/marketing/test/marketing.integration.test.ts -t LT-MKT-03
```

Select an owned loopback PostgreSQL cluster with `OBSERVATORY_PG_PORT` and `OBSERVATORY_PG_DIR`. No hosted model or delivery credentials are needed. All 57 selected Marketing integration, social and guard tests passed. Marketing TypeScript and the 284 generated-artifact checks passed. Live Surplus draft quality, the dedicated acceptance runner and deployed staging verification remain open.
