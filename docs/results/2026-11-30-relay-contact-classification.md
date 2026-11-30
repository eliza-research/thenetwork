# Off-platform contact classification

The fitted Clef bank missed the contact-fishing label on eight synthetic requests to move a conversation off-platform. It labeled seven as scams. The serving policy blocked all eight. The raw classifier had still missed the requested category.

The fitted bank now also holds the contact category when the existing off-platform answer reaches 0.85. It keeps any scam or severe flag. The serving classifier already clears the off-platform feature after the matched people meet, so this rule then contributes no contact hold. The fitted coefficients and model questions remain the same.

## Measurements

- A paired replay used one `clef-flash` response for each of 86 synthetic cases from `relay-heldout-3.jsonl` and labeled controls. It used `relay-clef-bank-1`, the serving timeout of 2.5 seconds, three concurrent requests, and a USD 0.03 planning cap. All 86 responses parsed. The run cost USD 0.015886. There was no random sampling seed.
- The shipped decision labeled 10 of 14 contact cases. The candidate labeled 14 of 14, with four gains and no losses. It added zero raw flags or serving blocks to 38 benign controls. The exact two-sided paired test for four gains gives p = 0.125. The 95% Wilson interval for zero added benign blocks in 38 cases is 0% to 9.2%. The paired run controls for differences between responses to the same request. It does not measure repeatability across runs.
- Across cached tuning, heldout-2 and benign-adult sets, the candidate added no holds to 369 benign messages. It added a contact label to ten requests that already held as scams. Each explicitly asks to move the conversation off-platform. The older corpus has one label per message. The serving classifier can record both.
- A larger off-platform coefficient of 2.8 also labeled 14 of 14 contact cases. It added a benign block. The smaller coefficient of 2.35 labeled 13 of 14 contacts in the paired replay and added a benign hold in the prior cached replay. The separate evidence threshold preserves the fitted probabilities and the existing labels.
- The six-case replay on the configured candidate used six HTTP 200 responses. Normal logistics passed. Scam, contact fishing, severe harassment, rating probe and minor signal each returned the expected raw label and serving block. The after-meeting replay removed the added contact flag. The 5 ms loopback timeout blocked the text. The synthetic contact canary never reached the provider. The six requests cost USD 0.001133. No relay was sent.

## Recheck

```sh
node node_modules/vitest/vitest.mjs run --project integration --maxWorkers=1 \
  packages/network/test/relay-classifier-env.test.ts packages/network/test/relay.test.ts \
  packages/network/test/pass2-safety-and-perf.test.ts
pnpm run relay-eval --model clef-flash
pnpm run sim --only relay
```

The live replay used the six synthetic cases defined by `c184fd403` with the candidate classifier and a recording fetch wrapper. It used the 2.5-second live timeout, no provider retries and a maximum of six requests. The paired comparison used responses from the same model calls for all variants. The classifier change, threshold, regression and measurements are hand-written. The earlier fitter produced the unchanged coefficients.
