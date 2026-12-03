# P4 direct onboarding replies

The rules-only Slop onboarding run missed direct answers to the distance and age-range questions. It asked for distance again after the member said “5 max ig.” It also missed “anwhere in the city” and “btween 18 and 26.” The parser now reads these forms when they are complete replies to the applicable question. The normal radius bounds and age-range checks still apply.

## Paired scripted run

Run `pnpm run sim --only onboard --json /tmp/slop-onboard.json` under Node 26.13 with no model provider keys. Both runs use seeds 13 and 14. The complete-profile gate scores the 564 simulated adults by their true age. The separate declared-adult cohort has 576 personas, including 12 minors who report an adult age. No model requests were made.

| Measure | Develop `511529252` | Revised parser |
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
