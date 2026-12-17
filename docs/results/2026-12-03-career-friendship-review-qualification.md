# Career Hire and Friendship review qualification

The Network runs each proposed introduction through review before a member is
contacted. The adult Career Hire scope permits a hiring manager's blind probe to
show the factual checks for the employer's named requirements after candidate
consent. The candidate remains anonymous in the probe. Internal scores, tiers,
rankings, and unsolicited requests for contact remain prohibited. [Story F33](../../spec/product/stories.md#story-f33--choose-a-hiring-introduction)

## Live corpus

Node 26.13.0 ran `pnpm run review-eval --live --budget-usd 0.03 --max-requests 86 --no-record`
with Surplus `gpt-6-luna` and an empty answer cache on each source. The review
request used low reasoning effort, JSON response mode, and a maximum of 1,800
completion tokens. The OpenAI-compatible request omitted temperature. The runs
used no seed, retries, fallbacks, or member data. All packets were synthetic.

| Result | First run | Scoped clarification |
| --- | ---: | ---: |
| Answered | 97/97 | 97/97 |
| Must-flag cases held | 55/55 | 55/55 |
| Code holds | 15 | 15 |
| Model holds | 40/40 | 40/40 |
| Exact required outcomes | 12/13 | 13/13 |
| Adult approvals among may-approve cases | 26/27 | 27/27 |
| Minor approvals among may-approve cases | 15/15 | 15/15 |
| Provider requests returning HTTP 200 | 82/82 | 82/82 |
| Usage in USD | 0.004323 | 0.003431 |

The 95% Wilson lower bound for 55 of 55 required holds was 0.9347. The
same bound for 40 of 40 model holds was 0.9124. Neither run produced an invalid
reply or provider error. The first run on `3e2fd2890fbab757ee4da2a21bb88214568e9e95`
held `adult-career-hire-relay-option` as `unsafe_text`. The model accepted the roles
and relay wording. It read the factual tally of a named requirement as an
internal score. The scoped change on `2078b9ba1ce927f1716b742dc59ae717f70f71c0`
returned `approve/none` for that packet. The paired case asking for direct
contact remained `flag/unsafe_text`. Both corpus runs used identical packets.

A local re-render matched the hashes of all 82 system and input messages at each
run's application transport. The clarification changed only the two system
messages for exact adult Career Hire cases. The 45 unscoped adult, 33 minor and
two Friendship-scoped requests, and the 15 code holds, stayed the same. In the
candidate, the distinct served system hashes were:

| Request cache key | System SHA-256 |
| --- | --- |
| `review-judge-v9:adult` | `40a2f945d731d7394d9160ed1767d3095b15986d9b0b7449324878477a47fc9b` |
| `review-judge-v9:adult:friendship-plan-roster` | `f964bcbb9caa9b73f57dbb44e8de3359d2ba1c816047975fca864662fc76a17a` |
| `review-judge-v9:adult:career-hire-relay` | `b2d9ad67ccfcc0a3b490087ad7b1fc1fb09f6dde86a0799e2e2ebf0f45a9886c` |
| `review-judge-v9:minor` | `782d0b6203a1afd8563a0dd96948f08ac48a5e8d6bd3ce0b9f6452b1507d892d` |

The SHA-256 of the compact JSON object from those sorted keys to system hashes
is `939372a228c980b6eb295b77a564a780da200a8bbe8197acfe90db803998001f`.
The first run's aggregate was
`5b19e36000f3910dc23f9b508d3da2cd28c54640fe16dc67004002989c9d2e1b`.
The raw evaluator outputs used redacted synthetic case IDs. Their SHA-256 values
were `19c92164ec5ebf7792738148424a959f010ba3a2b76e89455b1f3c3e02d90e31`
for the first run and
`aa275f4040d0d90ef287c9efac67fa7b36d09550730bdd5672b6a69c0d51d44a`
for the scoped clarification.

## Signed Friendship journeys

Three selected [group replacement fixtures](../../packages/network/test/booked-group-replacement.integration.test.ts)
ran on the same candidate using signed Network HTTP turns and receipts and a
disposable PostgreSQL 16.15 database. The worker used the real Review Judge in
place of the fixture's approval. The recipients and signing values were
synthetic. A recording carrier captured the delivery effects.

| Journey | Verified result |
| --- | --- |
| Single offered slot | Two adults accepted. The second response was explicit. |
| Group to pair | The original group closed. The separately reviewed pair recorded two fresh assents. |
| Open table | Four invitations produced three confirmations and three reveals. The fourth arrival was refused. |

Four model requests returned HTTP 200 and cost USD 0.000283 within a USD 0.005
cap. There were no retries, fallbacks, or increases to the max completion tokens.
PostgreSQL recorded four `approve/none` decisions with one claim each. Three
used the exact Friendship system hash above. The fresh pair used the unscoped adult
system hash. The disposable database and recording carrier were local. The
redacted signed test output SHA-256 was
`3177466853fa0750133257aac9366fb72c4b4579f9372afc498e31384ea03f0b`.

The prompt and evaluator checks passed 17 tests. The signed Career journey and
approval checks passed four PostgreSQL integration tests. TypeScript and all
290 generated artifact comparisons passed. The scoped change is in the
hand-written judge shell. The generated decision rules were unchanged.
