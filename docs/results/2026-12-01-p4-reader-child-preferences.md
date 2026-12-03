# Slop onboarding reader and child preferences (2026-12-01)

The optional reader inferred a partner exclusion from the synthetic message “no kids” on develop `129b47b5`. It recorded `no_kids_ever`, which excludes people who do not want children, and included it in the read-back. The fixed merge on `789c31f` keeps a child-related exclusion unset when the quoted clauses about children only mention the topic or state the sender’s own situation or preference. It still accepts separately stated exclusions and other supported fields.

## Commands and settings

```sh
node --import tsx scripts/sim.ts --only onboard
node --import tsx scripts/sim.ts --only onboard --llm
```

Node `26.13.0`. Live requests used `gpt-6-luna` on Surplus Intelligence, low reasoning effort, at most two JSON attempts, 900 output tokens and a 15-second reader deadline. Both runs had a cap of 1,500 HTTP requests and $2. The live environment exposed only the configured model credentials. No fallback or provider error occurred.

The paired control ran the same rules reader and simulation with seed 13 and 20 personas per city, as used by the live arm. The simulation produced 57 adults and three minors. The separate default rules run used seeds 13 and 14 and produced 576 adults.

## Results

| Measure | Develop `129b47b5` | Fixed `789c31f` |
|---|---:|---:|
| Ambiguous corpus inputs with an inferred value | 1 of 71 | 0 of 71 |
| Corpus read-backs with an unstated or sensitive fact | 1 | 0 |
| Complete adult profiles in the live simulation within 24 hours | 43 of 57 | 43 of 57 |
| Individual hard fields filled in the live simulation | 88.4% | 88.4% |
| Median member messages in the live simulation | 6 | 6 |
| Live provider requests | 954 | 954 |
| Live provider cost | $0.0333 | $0.0329 |

The paired rules-only arm also completed 43 of 57 profiles, filled 88.4% of individual fields, and took a median of six member messages. The two arms recorded zero wrong gender or seeking values after confirmation. The 576-adult rules run filled 89.7% of individual hard fields and completed 79.3% of profiles. These fixed simulations leave the 80% completion target and the real adult pilot open.

The deterministic regression failed before the merge fix. On the fixed source, all 24 offline blocking gates, all 25 live blocking gates, and all 30 live tracked checks passed. Root TypeScript and 284 generated artifact checks passed.

This record and the regression fixtures are hand-written. The existing simulation produced the measurements and used the checked-in generated rules.

## Replay of recorded responses

Two focused Surplus runs returned 21 successful HTTP responses for $0.000834, with zero fallbacks. Six recorded responses were replayed through the final merge. The replay held the bare child topic, the sender’s own preference, the ambiguous “who does” reference, and the question whose quoted text omitted the question mark. It kept the two supported partner exclusions and dropped an opposing label from one response that contained both. Local controls also preserve explicit exclusions about a parent or a child when those statements appear beside the sender’s own preferences.
