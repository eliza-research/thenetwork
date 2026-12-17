# Teen pair reservations and signed relay

## Failure observed

At `129b47b5`, a signed and verified Friendship request for two synthetic members aged 16 and 17 received an approval and sent the first probe. After the first member accepted, the service refused the second probe as `blocked_pair`. The approval had written a cross-app avoidance row and the source app read that row back as an ordinary avoid edge.

When both people completed verified phone changes concurrently, their two old/new history rows remained and there was no row for both current numbers. After a valid booking, the solo concierge handled a longer named relay request and the acknowledgment handler handled a short greeting. The signed turn also counted completed teen matches when selecting the target, so a completed match could prevent relaying to the current match.

## Changes

The shared database row carries the originating opportunity ID. Only that exact active reviewed opportunity can continue through its own reservation. Unknown origins, another opportunity, ordinary avoidance, true blocks, age and readiness restrictions and the staff stop remain effective. The approval and its whole roster's claims commit with the activity and outbound transaction. On contention the losing transaction rolls back and the service refuses the exact review revision. A phone change keeps the origin when it can prove one. Identity changes rewrite pair history serially and ambiguous collisions keep a restrictive reservation.

The signed turn recognises a short or long named text relay to a current reviewed teen match before it handles a booking reply or falls back to the concierge. The relay endpoint parses the original signed text and checks current relay authority before it calls the teen classifier. The common adult preclassification path still runs where its existing conditions permit it.

A source-app-wide exception would admit new attempts on that app. A separate approval ledger would require synchronizing two copies during approval, phone changes and erasure. The existing unique pair row supplies both a durable claim and a narrow continuation check.

## Evidence

- A genuine signed Friendship booking through the two probes and two assents persisted both yes answers and sent two confirmed-member reveals. The explicit blocked-pair control closed after the first probe. The same people were both teen eligible on ntwrk, but an actual signed request could not offer the pair across apps.
- Independently, two fresh ntwrk Friend members aged 16 and 17 booked an all-ages public venue after strict simulated review and two signed assents. Each probe omitted the peer name. The members received the peer name only after both said yes. One reveal used the recording carrier and the other used the signed gateway turn receipt.
- On `43298a854`, one real Surplus `gpt-6-luna` request returned HTTP 200 and `approve/none` under the strict minor rubric. The same signed synthetic Friendship journey booked and both staff stop and admin restore worked. The fixture clock was December 17, 2026 at 09:30 New York time, preserving the local weekday and the invitation windows. The request cost USD 0.000070. The client allowed one request, USD 0.01, zero retries, no fallback, a 45-second timeout and a 50-second deadline.
- The short and long signed relay requests each reproduced the closed turn before their routing change. The short greeting opened the signed turn after the fix. The longer request opened the turn and delivered once through the recording carrier. A real cross-app block entered after the turn opened prevented a new classifier call and delivery. A relay action submitted after the staff stop also produced no new call or delivery. Admin restore left the booking closed.
- The continuation test reproduced a completed introduction preventing a relay to a current match. After the change, only the current match can open a turn. The test also covers two current matches and verifies that the service waits for a match selection.
- A PostgreSQL contention test observed an actual transaction wait on canonical person locks. The competing reservation survived. The losing approval produced no partial roster claim and zero persisted outbound messages. The test used the real review worker with a deterministic judge and dry-run transport.
- A PostgreSQL concurrency test observed both verified phone moves succeed while the old implementation forked the row. The patched store retained one row for the two new digests, with the same origin and timestamp. Platform birth-date, number-change and identity-edge suites passed 42 tests.
- The fixtures used only synthetic people, an isolated PostgreSQL cluster and recording transports. The live strict reviewer was evaluated separately from the deterministic fixture controls. The case outcomes describe these fixtures.

## Recheck

```bash
REQUIRE_PG=1 node node_modules/vitest/vitest.mjs run --project e2e --maxWorkers=1 tests/e2e/teen-friend-intro.e2e.test.ts
REQUIRE_PG=1 node node_modules/vitest/vitest.mjs run --project integration --maxWorkers=1 \
  packages/network/test/review-judge.integration.test.ts packages/network/test/shared-relay.integration.test.ts \
  packages/engine/test/teen-friend-age.integration.test.ts packages/platform/test/birth-date.pg.test.ts \
  packages/platform/test/number-change.pg.test.ts packages/platform/test/identity-edges.pg.test.ts packages/platform/test/db.test.ts
REQUIRE_PG=1 node node_modules/vitest/vitest.mjs run --project integration --maxWorkers=1 \
  packages/network/test/teen-friend-intro.integration.test.ts packages/network/test/probe-replacement-consent.integration.test.ts \
  packages/network/test/probe-roster-queue.integration.test.ts
pnpm run typecheck
pnpm run spec:check-generated
```

The state wiring, migrations and tests are hand-written. The teen reservation and signed relay admission rules generate the application predicates.
