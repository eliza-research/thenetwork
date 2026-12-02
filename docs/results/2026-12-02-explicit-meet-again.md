# Explicit repeat feedback after a delivered booking

A signed Friends reply saying “It was great. I would love to meet them again.” stored positive feedback but no repeat consent on develop `129b47b5`. The same input now stores `repeatConsent: true`. The reader accepts the new wording as a final first-person statement. It accepts only the existing recognized feedback clauses before that statement. The existing repeat wording and group feedback reader stay unchanged. [Repeat rule](../../spec/repeatEncounter.md)

| Signed reply after the feedback prompt was received | Original | Corrected |
| --- | --- | --- |
| I would love to meet them again. | No repeat consent | Repeat consent |
| I would not want to meet them again. | No repeat consent | No repeat consent |
| I might want to meet them again. | No repeat consent | No repeat consent |
| Thanks once again. | No repeat consent | No repeat consent |

Each reply began with “It was great.” Five further signed cases checked a quotation, a later correction, a question, a reference to a coworker, and a later clarification about a cousin. An earlier local candidate saved repeat consent for all five. The bounded reader saves repeat consent for none of them. The test checked that replies sent before the prompt receipt or with a future receive time saved no feedback. Replaying the accepted reply kept one feedback record. The service ran over loopback HTTP with a simulated clock, disposable PostgreSQL and a recording carrier adapter. The parser is hand-written. No model or external carrier received a request.

```sh
REQUIRE_PG=1 node node_modules/vitest/vitest.mjs run --configLoader runner --no-cache \
  --project integration --maxWorkers=1 packages/network/test/calendar-invite.integration.test.ts \
  -t 'signed repeat feedback'
node scripts/spec-snapshots.ts --check
```

All ten selected signed wording and prompt-receipt cases passed. The meet-again feedback, second-encounter retry, and reply-complexity suites added 14 passing tests. Workspace TypeScript and all 284 generated artifact comparisons passed.

These checks cover the private feedback record. Live qualification of the later reviewed repeat booking remains part of LT-CORE-20.
