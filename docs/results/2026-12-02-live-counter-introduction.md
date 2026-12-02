# Sequential NYC introduction and private time counter

Two synthetic adult pairs ran through the Network service on `d944dc2f`. Each used disposable PostgreSQL and signed local Blooio requests. The delivery adapter used dry-run mode. The cases exercised the default engine path and the requester path. Both passed with the deterministic judge.

The live run used Surplus Intelligence `gpt-6-luna` for the production review worker and one synthetic participant reply. Review used prompt `review-judge-v8`, temperature 0 and low reasoning effort. Three requests returned HTTP 200 and cost 160 micro-USD in total. The engine proposal received `flag` with reason `weak_fit`. The requester proposal received `approve` and its first anonymous probe preceded the second. The actor then replied, “I’m interested in the climbing invitation! That time won’t work for me. Would Sunday at 2pm work?” The old path returned a no-match reply and relayed no counter.

The hand-written reader now binds an authored “that time won’t work” to the sole offered slot when it is a complete sentence followed by a named day-and-clock question. The proposal still needs a separate complete affirmative statement to relay that new time. The captured reply keeps the proposal open and asks for an explicit time choice. A separate “Yes” before the same counter relays only Sunday at 2pm, and assent to receiving updates does not authorize a counter. The existing cases still cover linked refusals, conditional alternatives, later explicit selection and keeping private names out of the relay.

```sh
REQUIRE_PG=1 node node_modules/vitest/vitest.mjs run --project integration \
  --maxWorkers=1 packages/network/test/service.test.ts -t 'LT-CORE-14 requires exact consent'
```

The signed cases also check that a recurring weekday cannot authorize an approximate counter. The live sample included one held engine proposal and one approved requester proposal. Full live acceptance still needs a qualifying engine proposal and a completed requester counter. The generic journey result cannot certify this case. [Approved probe order](../../spec/product/stories.md#story-f11--consider-a-one-to-one-introduction) · [Counter rule](../../spec/probeReply.md#a-suggested-alternative-needs-a-separate-yes-before-asking-for-new-times)
