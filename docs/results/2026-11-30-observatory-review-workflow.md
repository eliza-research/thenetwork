# Observatory review workflow

LT-OBS-04 was exercised through the local Observatory and Network HTTP services and disposable PostgreSQL 16 on develop `129b47b5`. The fixtures used the `ntwrk` and Friendship test apps, synthetic adult members, fixed clocks and seed 1. A deterministic review judge returned the fixture verdicts. Member contact was recorded in the local database.

| Action | Observed result |
| --- | --- |
| Read a held item's exact plan and probe previews | Both reads returned the requested current revision. The console wrote the `read_review_plan` or `read_review_probes` audit row before forwarding. The Network service independently wrote the same named reviewer's audit row. |
| Reuse a plan preview after a reroll | The original revision returned `404`. The new revision returned its updated preview and deadline. |
| Approve a held item with the wrong revision | `409 review_stale` with requested and refused result rows in each service. The fixture recorded no member contact. |
| Approve the same item with its current revision | `200`. PostgreSQL recorded the staff approval and the next tick produced the expected contact. |
| Reject a second judge-held item through the console | `200`. PostgreSQL recorded the rejection and both services recorded the same reviewer. No member contact followed. |
| Open judged history and stop a judge-approved item | The judged list returned the exact approval. The console's `step_stop_review` rows bracketed the Network service's `review_stop` rows under the same delegated reviewer. A subsequent reply and tick produced no further probe or reveal. |

Run the checks with a disposable loopback PostgreSQL instance configured through `OBSERVATORY_PG_PORT` and `OBSERVATORY_PG_DIR`.

```sh
node node_modules/vitest/vitest.mjs run --configLoader runner --no-cache \
  --project integration --maxWorkers=1 \
  apps/observatory/test/plan-review-preview.integration.test.ts \
  apps/observatory/test/probe-review-preview.integration.test.ts \
  packages/network/test/review-exception-queue.integration.test.ts \
  apps/observatory/test/staff-steps.integration.test.ts
```

The baseline passed seven tests. The expanded suite passed eight tests and dropped the disposable test databases. Signed-in staging acceptance with held and approved test opportunities remains pending.
