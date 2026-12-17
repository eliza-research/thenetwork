# No-show timing after the only attendee who arrived sends STOP

On December 2, 2026, three signed Friendship cases used four synthetic adults, real disposable PostgreSQL 16.15, and a local recording carrier adapter. The fixture uses seed 1 and the deterministic Review Judge. It makes no model calls. The no-show rule measures 12 and 18 minutes from arrival. [No-show rule](../../spec/meetupArrival.md#no-show-escalation-pings-at-12-minutes-and-notifies-the-waiting-attendee-at-18-minutes)

The first attendee sent STOP while three confirmed members remained. The booking stayed scheduled with those three members. The hand-written change starts the clock again on the next arrival when nobody was waiting. [Signed fixture](../../packages/network/test/meetup-no-show-claim.integration.test.ts)

| Signed case | Before on `b6cd2b9c` | After on `7ea857b67` |
|---|---|---|
| A arrives at T+0, stops at T+2, and B arrives at T+10 | C and D each received a ping at T+12. B received the waiting notice at T+18. | No ping or waiting notice at the old times. C and D each received one ping at T+22. B received one waiting notice at T+28. |
| B is already present before A stops | C and D each received one ping at T+12. B received one waiting notice at T+18. | The same three notifications reached the same members at T+12 and T+18. |
| A stops after both notices go out, and B then arrives | No ping or waiting notice repeated. | No ping or waiting notice repeated. |

The baseline failed the empty-gap case and passed the other two. The candidate passed all three in a six-file integration invocation. Root TypeScript and all 284 generated comparisons passed. The decisions in the generated artifacts are unchanged.

With an isolated loopback Postgres cluster and the repository dependencies ready, select the three cases with this command:

```bash
node node_modules/vitest/vitest.mjs run --configLoader runner --no-cache \
  --project integration --maxWorkers=1 \
  packages/network/test/meetup-no-show-claim.integration.test.ts -t 'STOP'
```

This evidence covers the signed local path with a recording adapter. Staged carrier timing and hosted validation remain open.
