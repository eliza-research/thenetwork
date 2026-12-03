# P4 direct onboarding replies

The rules-only Slop onboarding run missed direct answers to the distance and age-range questions. It asked for distance again after the member said “5 max ig.” It also missed “anwhere in the city” and “btween 18 and 26.” The parser now reads these forms when they are complete replies to the applicable question. The normal radius bounds and age-range checks still apply.

## Paired scripted run

Run `pnpm run sim --only onboard --json /tmp/slop-onboard.json` under Node 26.13 with no model provider keys. Both runs use seeds 13 and 14. The complete-profile gate scores the 564 simulated adults by their true age. The separate declared-adult cohort has 576 personas, including 12 minors who report an adult age. No model requests were made.

| Measure | Develop `511529252` | Initial revision `e1770b5d5` |
| --- | ---: | ---: |
| Simulated adults with all hard fields within 24 hours | 448/564 (79.4%) | 450/564 (79.8%) |
| Declared adults with all hard fields within 24 hours | 457/576 (79.3%) | 461/576 (80.0%) |
| Individual hard fields within 24 hours, declared adults | 89.7% | 89.9% |
| Read-backs confirmed within 24 hours, declared adults | 63.5% | 64.2% |
| Median member messages, declared adults | 7 | 7 |
| Blocking onboarding checks passed | 23/23 | 23/23 |
| Wrong gender or seeking values after confirmation | 0 | 0 |

The new tracked gate reports the count of complete adult profiles alongside the existing average field fill. It uses the underlying fraction before display rounding. In the paired run, the adult cohort remained below 80%. The same scoring condition measured both parsers. The hidden age is used only for simulation scoring. The paired result describes this fixed scripted population. Confidence intervals for real members cannot be estimated from this run. P4 still requires the real-adult phone cohort, conversational turn counts, and the rules-only versus live-reader comparison for that cohort.

## Signed service and controls

With a local disposable PostgreSQL 16 server, run the signed Blooio HTTP service cases.

```sh
node node_modules/vitest/vitest.mjs run --configLoader runner --no-cache --maxWorkers=1 \
  --project integration packages/network/test/service-apps.test.ts \
  --testNamePattern 'slop onboarding is the engine|slop read-back'
```

On develop, “5 max ig” followed by the ZIP caused another distance question. The unit-bearing control went to the read-back. With the fix, the service accepted “btween 28 and 38,” then “5 max ig” and the ZIP. The read-back showed ages 28 to 38, five miles and the correct ZIP. The profile stored the structured values and confirmed only after a separate yes. All three selected signed cases passed.

The first implementation accepted a third-person age range and retracted answers such as “5 lol. no actually.” Four new ambiguous controls reproduced those errors before the whole-reply check. The final parser returned no preference for all four. The hand-written parser still uses the existing generated age and radius rules.

## Direct radius with laughter

On `e1770b5d5`, a signed distance reply of “5 haha” followed by ZIP 11211 led to a second distance question. With the same inputs, the next message is the read-back with a five-mile radius. The stored profile confirms after a separate yes. The signed controls for “5mi” and “5 lol” still reach the read-back. “She says 5 haha” and “5 haha. no actually” leave distance unset. The corpus also checks an answer outside the distance question and a radius above the limit.

The rules-only rerun on seeds 13 and 14 passed all 23 blocking gates. Complete true-adult profiles rose from 450/564 to 451/564 (79.96%), still below 80% before rounding. Three personas gave a direct distance with laughter. One reached the ZIP question earlier and the simulator supplied a valid ZIP on the changed turn path. In the original exact-head diagnostic, 106 of 114 incomplete true adults ended on a simulated unanswered question and eight exhausted the questions. The phone cohort and live-reader comparison remain pending.

## Serving prompt order in the simulation

Ten signed HTTP and PostgreSQL controls compared actual replies with both prompt selectors on the same profile and member reply. After “I'm bi,” the service asks which genders the member wants to meet. The old simulator repeated the combined orientation question. A reply of “hmm” to the distance question leads to location in the service and another distance question in the old simulator. The service can ask for distance again after the ZIP reply. A hedged read-back answer or a range correction leaves confirmation unset and moves to the next eligible question. The old simulator repeated the read-back immediately and allowed a third. A plain “yep” confirms in both.

The simulator now uses the serving prompt selector and records read-backs in the same per-reason ask counts. On the same seeds, 447/564 true adults (79.26%) completed all hard fields within 24 hours, down from 451/564 (79.96%). All 23 blocking gates passed, with zero incorrect gender or seeking values after confirmation. The declared-adult confirmation rate was 64.6%, up from 64.2%. With the same serving prompt order and the original develop parser and corpus, 446/564 (79.08%) completed. Under the corrected measurement, the parser change improves completion by one profile.

Opening texts, reply probabilities, latency, and the six-hour synthetic reminder still come from the simulator. Changed question order can draw different later replies for the same persona. The 24-hour outcome still counts true adults with all hard fields, including profiles awaiting confirmation. The real phone cohort and live-reader comparison remain pending.

## Home ZIP context

On `e6fad3d8c`, signed replies that gave a work or former ZIP before a current home neighborhood read back the wrong ZIP. A work ZIP also replaced a confirmed home ZIP and cleared confirmation. Numeric ZIPs now use the same non-home exclusions as named places. The same signed replies read back Astoria. Mentioning work keeps the confirmed home ZIP. A later explicit home ZIP correction still appears in a new read-back and needs a separate yes.

On seeds 13 and 14, all 23 blocking rules-only gates passed. The same 447/564 true adults (79.26%) completed their hard fields within 24 hours. The synthetic conversations contain no work or former-home ZIP replies. The signed cases establish the correction on that input. The real phone cohort and live-reader comparison remain pending.
