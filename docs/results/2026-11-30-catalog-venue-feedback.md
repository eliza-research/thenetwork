# Signed feedback for a booked catalog venue

The Network reads the current public venue catalog when it books a meeting.
Its local venue history starts from the bundled seeds. A booked venue outside
those seeds could therefore receive a valid feedback reply without a prior
update. The feedback handler now adds the exact booked record from the
current catalog when it is absent from the local history. The existing
feedback handler then updates that venue's prior and the member's rejection
history.

## Signed comparison

The fixture used two synthetic adults, a fixed clock, seed 1, signed loopback
HTTP, and disposable PostgreSQL. The signed assent booked a public fixture
cafe that was present in Postgres and outside the bundled seed set. The
outbound adapter recorded acceptance of the post-meeting prompt. The member
sent the same negative venue feedback twice using one signed message ID.
The fixture used a simulated review and outbound adapter and made zero live
requests.

| Source | Persisted result for the same feedback |
| --- | --- |
| `129b47b5` with the new fixture | One member response was recorded. The venue had no prior in the runtime's stored history. |
| Fixed source | One member response was recorded. The default prior moved from `{alpha: 4, beta: 3}` to `{alpha: 4, beta: 5}` once. The member's rejection was recorded, and the same cafe was excluded from a later selection for the pair. |

All 36 cases across five booking, attendance, feedback, and repeat-location
files passed. The snapshot check matched all 284 generated artifacts.

## Recheck

```sh
node node_modules/vitest/vitest.mjs run --configLoader runner --no-cache --project integration --maxWorkers=1 \
  packages/network/test/calendar-invite.integration.test.ts \
  packages/network/test/feedback-meet-again.integration.test.ts \
  packages/network/test/second-encounter-location.integration.test.ts \
  packages/network/test/second-encounter-time-retry-preferences.test.ts \
  packages/network/test/pass3-journeys-coordination.test.ts
node scripts/spec-snapshots.ts --check
```

The change covers records with an exact ID in the existing public catalog.
It uses the network's own PostgreSQL history. The [F54 decision](../../spec/product/stories.md#story-f54--decide-keep-meetups-on-track-with-arrival-pivots-panic-halt-and-quiet-hour-follow-ups)
still owns broader first-party prior coverage for ordinary venues outside
that catalog. LT-CORE-20 also needs a decision on the manifest's minute-45
expectation and a repeat booking qualified with a live Review Judge.
