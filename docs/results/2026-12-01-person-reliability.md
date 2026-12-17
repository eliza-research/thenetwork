# Project meetup reliability to the verified person

The signed Friendship service recorded two provisional no-show strikes on the booking member. A signed first self-report without an arrival report did the same. On develop `129b47b5`, both journeys left the person's PostgreSQL reliability row absent. A separate app could not read the strike in matching.

The runtime now writes the scoped booking result and person reliability in one transaction. A later signed report of the same provisional absence still leaves two strikes through attendance settlement. Career matching reads those strikes for the same person. Older, more restrictive app history stays in use until its applicable evidence projects. This change makes no bulk historical estimate.

The same person re-enrolls after an ordinary erasure and retains the reliability row. Verified phone changes preserve the person and matching readback. A new owner of the old number and a new owner after staff release each get their own person record and no previous strike. [Reliability rule](../../spec/qualityAndLeague.md#weighted-strikes-preserve-first-no-show-grace-and-decay-after-two-clean-attendances) · [Account erasure](../../spec/accountPrivacy.md#erasure-follows-the-authorized-person-across-a-number-change)

In the race regression, a verified person's phone entered review after a provisional strike was ready and before the save. The shared row correctly kept its existing one strike. Commit `240eba9f` marked the local effect as projected anyway. After a same-owner lift, matching returned one strike and no provisional flag. The final transaction marks the local history only when its shared write succeeds. On a skipped write, matching after the lift retains the two local provisional strikes. Reliability writes serialize by person after the unit's identity and age effects.

Two alternatives were considered. Copying each app's aggregate can overwrite a concurrent app result or count a second first absence. An asynchronous ledger job can leave a window where one app has saved a strike and another app still acts without it.

The fixtures used signed loopback HTTP, disposable PostgreSQL, a stepped clock, and simulated outbound transport. They sent no member messages and made no provider requests. The test and service code are hand-written and use the existing generated strike weights. The staged meetup, (T+45) timing question, and natural reschedule acceptance remain open.

```sh
REQUIRE_PG=1 pnpm exec vitest run --project integration --maxWorkers 1 \
  packages/network/test/calendar-invite.integration.test.ts \
  packages/platform/test/pass4-quality-safety.pg.test.ts
```
