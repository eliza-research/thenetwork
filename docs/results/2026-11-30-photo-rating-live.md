# Slop photo rating with live Workers AI

On develop `129b47b5`, the real Slop upload path went through the site router and backend over loopback HTTP and used disposable PostgreSQL. It used local photo storage, the fake browser phone-verification provider, and dry-run delivery. The only external service called was Workers AI `clef`.

| Input | HTTP upload | Workers AI | Stored result |
| --- | --- | --- | --- |
| Synthetic single-adult portrait | 200 | 200, one-adult score 0.9768 | One `agent_private` appearance row with three finite scores in `[-3, 3]`. One estimated `photo_rating` cost row. |
| Synthetic three-adult group | 200 | 200, one-adult score 0.0085 | Photo stored. No appearance or estimated cost row. |
| Synthetic full-length adult portrait | 200 | 200, one-adult score 0.9725 | One `agent_private` appearance row with three finite scores in `[-3, 3]` and a body-type field. One estimated `photo_rating` cost row. |
| A member recorded as 16 | 403 `adults_only` | Zero requests | No photo, appearance or cost row. |
| A 4,610,673-byte image uploaded by an adult | 200 | Zero requests | Photo stored under the 8 MiB upload limit. The image exceeds the 4 MiB rating limit. No appearance or cost row. |

The rater also returned `null` for the synthetic age-16 subject and refused the oversized image when called directly. These guards made zero provider requests. There were zero delivered member messages. The private fixture verifies data scope, field presence and bounds without publishing ratings or body-type values.

The focused run used the shipped `placeholder-0` weights, the default 12-second request timeout and a cap of three fixture allowlisted calls. No retry occurred. All three provider requests returned HTTP 200 and reported 8,190 input tokens. The estimated provider cost at the repository rate is USD 0.001966. The application kept two estimated cost rows of USD 0.000425 each. The oversized control used a deterministic PNG with seed 85408. The three adult image fixtures were made with ImageGen for this test. The initial two-call run reached the same scores for the headshot and group gates.

The paid group response has no application cost row because the approved cost rule exempts a null result. Changing that accounting would require a separate decision. [Cost rule](../../spec/costLedger.md#charge-code-sends-photo-tries-and-priced-model-attempts)

LT-CORE-08 also requires calibrated fitted weights. The serving check exercised the default weights. No approved fitted file was configured in the checked local environments. This validates the default path and guards. The fitted-weight qualification stays open. [Live test plan](../testing/2026-11-27-live-testing-plan-and-manifest.md) · [Calibration requirements](2026-10-09-clef-fitting.md)
