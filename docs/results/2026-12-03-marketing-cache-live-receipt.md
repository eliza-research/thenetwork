# Marketing cache live receipt

LT-MKT-05 runs the authenticated Marketing HTTP test with a disposable PostgreSQL 16 database. Two synthetic adult contacts use the same prompt. The runner verifies both fresh drafts, both cache replays, the preview cache and four deterministic tasks. The model is Surplus `gpt-6-luna`, with low reasoning effort, a 700-token completion limit, two requests and USD 0.01 reserved per run. Retries and fallback are disabled. The service uses a fixed fixture clock.

## Before and after

| Revision or run | Observed result |
| --- | --- |
| #1147 `bef6875c` | The CLI received a Surplus credential and ran the loopback fixture. It recorded `manual_pending`, zero requests and zero cost. The Marketing and runner sources match the applied patch on `511529252`. |
| `lt-6a00521d` before the ledger fix | Two Surplus HTTP 200 responses for identical request bodies cost USD 0.000050. Both Network rows held the correct numeric cost and quantity. The bridge had encoded their JSON detail as a string, so its model field read as null. The runner recorded the failed test and both costs. |
| Deterministic control | The same authenticated loopback requests reproduced the JSON error. The corrected writer stored JSON objects with the expected source, model, quantity and cost. The normal Marketing suite now runs this control with a synthetic Surplus endpoint. |
| `lt-a7ce4d06` after the ledger fix | Two Surplus HTTP 200 responses for identical request bodies used 654 input tokens and 300 output tokens and cost USD 0.000065. The Marketing trajectories and Network rows matched both receipts. The cache replays and four deterministic tasks made zero requests. No outreach rows were added. |
| Resume `lt-a7ce4d06` | The runner skipped the verified local case. Its state retained the same two requests and USD 0.000065. |

Marketing now passes the detail object to the same PostgreSQL driver used by the Network cost sink. PostgreSQL still includes historical rows in numeric spend totals. The fix changes the hand-written database adapter. The spec and generated rules represent the existing cost behavior.

## Reproduce locally

Generate the local CSS and start an owned loopback PostgreSQL cluster on an unused port. Export its `OBSERVATORY_PG_PORT` and the Surplus key before running the live test.

```sh
pnpm run connector:css
node --import tsx scripts/live-test/cli.ts run --phase 3 --only LT-MKT-05 --json \
  --state runs/marketing-cache-live.json --log-dir runs/marketing-cache-live \
  --budget-usd 0.01 --max-requests 2
```

Without a Surplus key, the same command runs the loopback provider fixture. With one available request and a key, the runner stops the live case before the first request. All six disposable database runs used for the comparison left zero fixture databases.

All 70 Marketing HTTP and live-runner tests passed. Root and Marketing TypeScript passed. The generated-artifact check verified all 286 files. The final runner records `manual_pending` for staged acceptance.

Redacted `lt-a7ce4d06` case receipt SHA-256 `dafc4d593ba4bd97f6db215d721c98743f06a8e4f6501e905faa701cbd3acafe`.
