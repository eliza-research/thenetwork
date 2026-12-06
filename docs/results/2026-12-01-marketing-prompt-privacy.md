# Marketing prompt privacy evidence

Issue #854, LT-MKT-04. Run on December 1, 2026 against local Marketing HTTP and disposable PostgreSQL. The HTTP field parsing and forwarding are hand-written. The existing prompt fence and output guard process the forwarded note.

## Matched HTTP regression

Run `REQUIRE_PG=1 node node_modules/vitest/vitest.mjs run --configLoader runner --project integration --maxWorkers 1 apps/marketing/test/marketing.integration.test.ts -t LT-MKT-04`. Use a disposable local PostgreSQL instance and a loopback completion endpoint. The test uses two fixed fictional notes and a fictional number. It has no random sample.

| Check | Develop `129b47b5` | With fix |
| --- | --- | --- |
| Notice with outside context | HTTP 200. The provider prompt omitted the note. | HTTP 200. The provider prompt included the logistics inside the external-context fence and masked the fictional number. |
| Same prompt with the output-control note | HTTP 200. The route reused the first draft after dropping the new note. | HTTP 403. The existing output guard discarded the scripted response that contained the fictional number. The response contained no draft and the stored trajectory recorded `leakBlocked: true`. |
| Object and over-limit string | HTTP 200 for both. | HTTP 400 for both. No additional provider calls. |

All 69 tests passed across the Marketing integration, fence, overhaul, social and issue #854 guard suites. The Marketing TypeScript check passed.

## Surplus inference

One request went through the authenticated agent tick route to Surplus Intelligence's `gpt-6-luna`. It used low reasoning, a 700-token completion cap, zero retries and no fallback. The provider request contained the fenced fictional logistics and masked the fictional phone number. The route returned HTTP 200 with a usable Saturday notice. The provider and PostgreSQL receipts matched at 364 input tokens, 13 output tokens and USD 0.000012. The outreach table stayed empty.

This was a one-request check against a live model with synthetic data. The blocked output came from the separate loopback fixture. Staging and the shared live-test runner still need case-specific verification.
