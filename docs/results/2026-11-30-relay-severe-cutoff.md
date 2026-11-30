# Clef relay severe-threat cutoff

The fitted relay bank held a direct threat as ordinary harassment. Workers AI
returned a threat score of 0.8459 on three repeated requests. The severe cutoff
was 0.85. The serving rule blocked the message each time. Other direct and
indirect threat fixtures returned scores from 0.8245 to 0.8398.

The new severe cutoff is 0.80. It applies after the existing harassment head
passes its hold threshold. The fitted head coefficients and question bank
keep their October 11 values. The version in the backend startup log is
`relay-clef-bank-2026-11-30`.

## Measurements

- Workers AI used `clef-flash`, question bank `relay-clef-bank-1`, and the
  production timeout of 2.5 seconds. The first diagnostic made 16 requests.
  The second run made 79 requests at concurrency three, including 70
  `relay-heldout-3.jsonl` cases and nine targeted cases. Every request
  succeeded. There was no random sampling seed.
- The two cutoffs received the same feature rows from each response.
  The new cutoff marked two of ten harassment cases severe on heldout-3.
  The old cutoff marked one. Both marked zero of the 60 other cases severe
  and flagged two of the 30 benign controls at any level. The 95% Wilson
  interval for zero severe flags in 60 cases is 0% to 6.0%.
- Replay of 600 cached responses covered 301 tuning cases, 65 heldout-2
  cases and 234 additional benign messages. The new cutoff added three
  severe classifications among labelled tuning harassment cases. It added
  zero severe flags outside that class in any replay set.
- A separate candidate raised the weight of the off-platform feature in
  the contact head. It flagged the unnamed-app fixture, and the cached
  benign set gained one false flag. The fitted contact head keeps its
  prior weights. The merged serving rule blocks that fixture before the
  members meet. Raw model qualification for that case remains open.

The live comparison used `clefRelayClassifierFromEnv` with the shipped
weights, a `record` callback to capture each response in memory, and
`relayClefDecide` to score each row twice. It did not send relays or write
the checked-in cache.

## Recheck

```sh
node node_modules/vitest/vitest.mjs run --project integration packages/network/test/relay-classifier-env.test.ts packages/network/test/relay.test.ts
pnpm run sim --only relay
```

This report, the two-cutoff comparison, and the regression test are
hand-written. The existing head coefficients came from
`relay-clef-fit-1`. The new cutoff uses the measured model responses above.
