# Sequential NYC introduction and private time counter

Two synthetic adult pairs ran through the Network service on `d944dc2f`. Each used disposable PostgreSQL and signed local Blooio requests. The delivery adapter used dry-run mode. The cases exercised the default engine path and the requester path. Both passed with the deterministic judge.

The live run used Surplus Intelligence `gpt-6-luna` for the production review worker and one synthetic participant reply. Review used prompt `review-judge-v8`, temperature 0 and low reasoning effort. Three requests returned HTTP 200 and cost 160 micro-USD in total. The engine proposal received `flag` with reason `weak_fit`. The requester proposal received `approve` and its first anonymous probe preceded the second. The actor then replied, “I’m interested in the climbing invitation! That time won’t work for me. Would Sunday at 2pm work?” The old path returned a no-match reply and relayed no counter.

The hand-written reader now binds an authored “that time won’t work” to the sole offered slot when it is a complete sentence followed by a named day-and-clock question. The proposal still needs a separate complete affirmative statement to relay that new time. The captured reply keeps the proposal open and asks for an explicit time choice. A separate “Yes” before the same counter relays only Sunday at 2pm, and assent to receiving updates does not authorize a counter. The existing cases still cover linked refusals, conditional alternatives, later explicit selection and keeping private names out of the relay.

```sh
REQUIRE_PG=1 node node_modules/vitest/vitest.mjs run --project integration \
  --maxWorkers=1 packages/network/test/service.test.ts -t 'LT-CORE-14 requires exact consent'
```

The signed cases also check that a recurring weekday cannot authorize an approximate counter. The live sample included one held engine proposal and one approved requester proposal. At that point, live acceptance still needed a qualifying engine proposal and a completed requester counter. The generic journey result cannot certify this case. [Approved probe order](../../spec/product/stories.md#story-f11--consider-a-one-to-one-introduction) · [Counter rule](../../spec/probeReply.md#a-suggested-alternative-needs-a-separate-yes-before-asking-for-new-times)

## Dedicated Phase 1 run

The previous signed fixture used climbing only for matching. The production review packet correctly kept the activity private, so the live judge saw a generic reason and held the engine pair. The qualified fixture lets both synthetic members share climbing. Matchable hiking and belaying remain private. The resulting engine packet contains an anonymous climbing reason, and the requester packet retains the requested activity.

A second live attempt approved both review packets but relayed neither counter. An isolated call to the same responder prompt produced “Yes. Saturday at 10am won’t work for me. Would Sunday at 2pm work?” The parser now checks that the named refusal matches the sole slot offered to that member. A different clock, a recurring day, and assent to an unrelated action send no counter.

On source `f534aebe`, the canonical runner returned `passed` for the engine and requester journeys. Each named test recorded zero contact before approval, one anonymous probe before the first assent, and a separate probe for the other member after that assent. A live actor reply relayed exactly Sunday at 2pm without names, a phone number, or matchable interests. A later counter made no second relay. The fixture used signed requests, an isolated local PostgreSQL database, and dry-run delivery.

| Origin | Review status | Actor status | Cost |
| --- | --- | --- | --- |
| Engine | HTTP 200, approve | HTTP 200 | 32 micro-USD |
| Request | HTTP 200, approve | HTTP 200 | 37 micro-USD |

Both approvals used `review-judge-v8`. All four requests used Surplus Intelligence `gpt-6-luna`. The runner used no fallback, spent 69 micro-USD, and removed the test database. The result carries the dedicated `nyc_pair_acceptance` key. The runner tests verify that a generic checkpoint reopens and that a real hold stays incomplete. All 24 runner tests passed. The same-input baseline failed three named-clock assertions on the previous serving code. The corrected signed suite passed all 18 selected cases. The dedicated run on `bb981220` also checked the actual two synthetic phone numbers across all outbound messages. Both origins passed again on four HTTP 200 model calls costing 215 micro-USD. The disposable database was removed.

```sh
pnpm run live-test -- run --only LT-CORE-14 --budget-usd 0.25 --max-requests 4 \
  --state /absolute/path/to/state.json --log-dir /absolute/path/to/logs --json
```

Use a fresh disposable local PostgreSQL cluster through `OBSERVATORY_PG_PORT`. Hosted checks and merge remain open. The approved sequential probe rule governs this case. The historical parallel and area-counter criteria need separate product decisions.
