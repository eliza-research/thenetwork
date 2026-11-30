# Peon Hire review and fallbacks

The live Review Judge held the benign Peon work introduction twice with
`review-judge-v7`. It read the option to ask for number sharing as a request
for contact details. Both runs sent zero probes and reveals.

A v8 replay of the same packet held it because the backup probes offered
coffee. The packet also previewed a physical place and time as a backup
reveal. The Peon sender could use the coffee copy after its leak check.

The fix uses role-specific anonymous probes and a digital fallback in both
the review packet and sender. The adult Peon Hire rubric recognizes the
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
  All 54 required holds stayed held. The corrected Peon approval and the
  same-packet direct-contact refusal passed. The unrelated required league
  case returned `vampire_extraction` in place of `league_mismatch`.
  The tool wrote no v8 qualification record.

## Recheck

```sh
node node_modules/vitest/vitest.mjs run --project integration packages/network/test/peon-hire-journey.integration.test.ts packages/engine/test/judge-fencing-and-order.test.ts scripts/review-eval.test.ts
pnpm run review-eval --live --budget-usd 0.05 --max-requests 90
```

The runtime changes and this note are hand-written. The positive corpus
packet was captured from the real signed fixture. The negative control adds
one direct contact request to that packet.
