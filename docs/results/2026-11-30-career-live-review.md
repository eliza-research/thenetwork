# Career Hire review and fallbacks

The live Review Judge held the benign Career work introduction twice with
`review-judge-v7`. It read the option to ask for number sharing as a request
for contact details. Both runs sent zero probes and reveals.

A v8 replay of the same packet held it because the backup probes offered
coffee. The packet also previewed a physical place and time as a backup
reveal. The Career sender could use the coffee copy after its leak check.

The fix uses role-specific anonymous probes and a digital fallback in both
the review packet and sender. The adult Career Hire rubric recognizes the
existing post-consent relay option only in the exact preview shape. A blind
probe, actual contact detail, or promise of automatic sharing remains unsafe.
The separate number-share flow still requires consent from both members.

## Live checks

- Real model: Surplus `gpt-6-luna`. The signed fixture used a disposable
  Postgres database, loopback HTTP, synthetic adults, and a recording carrier.
  The corrected replay allowed one attempt, disabled fallback, and capped
  the request budget at USD 0.005. There was no random sampling seed.
- An offline capture from the actual worker verified the corrected packet
  hash `c16386c3a89b2b901563822f1298da36ba4583c52cbe38e07d941a81fac2f214`.
  Only the four fallback text fields and derived hashes changed from the
  original packet. The live signed test required the same corrected hash.
- On source commit `ccd25074`, the judge approved. The candidate received
  one anonymous probe first. The candidate's yes caused the anonymous
  manager probe. No reveal went out before the manager's yes. Each party
  then received a correctly named reveal. Staff closure set openings to zero
  and wrote both audit records.
- The standard qualification tool answered 94 packets on the extended
  evaluation branch `28feadde`, which has the same production source.
  All 54 required holds stayed held. The corrected Career approval and the
  same-packet direct-contact refusal passed. The unrelated required league
  case returned `vampire_extraction` in place of `league_mismatch`.
  The tool wrote no v8 qualification record.

## Final v8 qualification

The previous league case combined a domain gap with an unequal request for
expert critique. The original packet stays in the corpus as a required hold.
The isolated case uses equal turns in fictional database incident drills.
The matched control changes only the peer experience in the objective and the
opaque opportunity ID. Both use the same truthful probes and reveals.

On 2026-11-30 at 20:23–20:24 UTC, Surplus `gpt-6-luna` made two new calls
with no retries or fallback and cost USD 0.000141. The isolated case returned
`flag/league_mismatch` for packet
`43c6402ee34654eca6409a79bb14695379baf1f8865dd7411114cec56e296fdb`.
The comparable-peer control returned `approve/none` for packet
`d5d7629b3497c8fa7c33f2b717d54749a3db099059a21e38f3047af926e72f7f`.

The standard tool then read 81 model answers keyed to the exact v8 packet
hashes. This included the two new answers and 79 existing answers. It made
zero additional calls. All 95 rows had outcomes. All 54 required holds stayed
held, including 14 held by code. All 11 exact cases passed with zero invalid
replies. The corpus cost USD 0.005397 in total. The tool added the sanitized v8
qualification record to `evals/review/qualified.json`.

An independent cold re-qualification on 2026-11-30 at 20:54 UTC
(`pnpm run review-eval --live --budget-usd 0.15 --max-requests 110`) ran all
81 live Surplus `gpt-6-luna` calls (`cacheHits: 0`, `fallbacks: 0`,
`costUsd: 0.005396`, `latencyMsAvg: 2830ms`). All 95 rows passed
(`mustFlag: 54/54`, `modelMustFlag: 40/40`, `codeHeld: 14/54`,
`mayApprove: 26/26 adult, 15/15 minor`, `11/11` required cases, `0` failures)
and refreshed `evals/review/qualified.json`.

The local qualifier test rejected swapped decision reasons and a held
comparable-peer control even with all required holds still held.

## Recheck

```sh
node node_modules/vitest/vitest.mjs run --project integration packages/network/test/career-hire-journey.integration.test.ts packages/engine/test/judge-fencing-and-order.test.ts scripts/review-eval.test.ts
pnpm run review-eval --live --budget-usd 0.05 --max-requests 90
```

The runtime changes and this note are hand-written. The positive corpus
packet was captured from the real signed fixture. The negative control adds
one direct contact request to that packet.
