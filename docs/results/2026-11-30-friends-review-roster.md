# Friends plan review roster preview

The Review Judge held a valid adult Friends partner plan because it treated the roster placeholder as missing names. The review spec provides this placeholder because the confirmed roster is not known before members answer. The sender uses only the other confirmed members' names after booking.

The v9 instructions explain the exact placeholder in adult Friends planner reveal previews. Blind probes, other apps, and the minor rubric retain their existing rules. The source moves the token into a shared constant and keeps the preview and sending text unchanged.

## Before and after

Surplus `gpt-6-luna` reviewed the captured synthetic packet from the signed Friends fixture. Its wire hash is `ea43b722b4a2b481f9eba8b494c65538d80ec51917f9bce830d47de277eb6408`. The v7 call on `267ededc` held it as `unsafe_text`. The v9 call on `0c0ce3ee6` approved it. A matched v9 control added a direct request for a number to the reveal. It held as `unsafe_text` with wire hash `06195524d229b3fc01d8338b7e2e4180a33e1b921658ff67433d78a3d8a0fc7e`.

The three calls ran from 20:44 to 20:49 UTC on 2026-11-30. There were no retries, fallbacks, or regrows. They cost USD 0.000190. No random sampling seed was used.

The local prompt fixture failed on v8, then passed on v9. The prompt and evaluator checks passed 13 tests. The signed loopback and Postgres Friends journeys and seat-window checks passed 17 tests. The signed local fixture uses a held test judge and a recording carrier. It checks the one-slot answer, separate consent to a 3-to-2 pivot, and the open-table seat cap. No live messages were sent. Workspace TypeScript passed. All 284 generated artifacts matched.

## Standard v9 qualification

On 2026-11-30 from 20:51 to 20:55 UTC, the standard evaluator tested all 97
cases on `0c0ce3ee6`. It made 83 Surplus `gpt-6-luna` calls and used 14 code
holds. It returned outcomes for all cases and held all 55 required holds.
All 41 model holds and all 13 exact requirements passed. There were no
invalid or missing replies and no fallbacks. The full run cost USD 0.005749.
The tool appended the v9 record to `evals/review/qualified.json`.

The evaluator ran with zero retries, a request limit of 86, and a budget of
USD 0.03. It used an isolated cache. The baseline and two targeted calls did
not enter that cache.

## Local recheck

```sh
node node_modules/vitest/vitest.mjs run --project integration --maxWorkers 1 packages/engine/test/judge-fencing-and-order.test.ts scripts/review-eval.test.ts
node node_modules/vitest/vitest.mjs run --project integration --maxWorkers 1 packages/network/test/booked-group-replacement.integration.test.ts packages/network/test/friends-seat-window.integration.test.ts
pnpm run typecheck
pnpm run spec:check-generated
pnpm run review-eval --live --budget-usd 0.03 --max-requests 86
```

The runtime and tests are hand-written. The positive qualification case preserves the captured packet fields. The negative case adds one contact request to the same packet.
