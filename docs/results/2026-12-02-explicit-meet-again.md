# Explicit repeat feedback after a delivered booking

A signed Friendship reply saying “It was great. I would love to meet them again.” stored positive feedback but no repeat consent on develop `129b47b5`. The same input now stores `repeatConsent: true`. The reader accepts the new wording as a final first-person statement. A preceding statement must be a recognized description of the same meeting. [Repeat rule](../../spec/repeatEncounter.md)

| Signed reply after the feedback prompt was received | Original | Corrected |
| --- | --- | --- |
| I would love to meet them again. | No repeat consent | Repeat consent |
| I would not want to meet them again. | No repeat consent | No repeat consent |
| I might want to meet them again. | No repeat consent | No repeat consent |
| Thanks once again. | No repeat consent | No repeat consent |

Each reply began with “It was great.” Five further signed cases checked a quotation, a later correction, a question, a reference to a coworker, and a later clarification about a cousin. An earlier local candidate saved repeat consent for all five. The bounded reader saves repeat consent for none of them. The test checked that replies sent before the prompt receipt or with a future receive time saved no feedback. Replaying the accepted reply kept one feedback record. The service ran over loopback HTTP with a simulated clock, disposable PostgreSQL and a recording carrier adapter. The hand-written parser recorded the private reply. This set of wording checks used no provider requests.

```sh
REQUIRE_PG=1 node node_modules/vitest/vitest.mjs run --configLoader runner --no-cache \
  --project integration --maxWorkers=1 packages/network/test/calendar-invite.integration.test.ts \
  -t 'signed repeat feedback'
node scripts/spec-snapshots.ts --check
```

All ten selected signed wording and prompt-receipt cases passed. The meet-again feedback, second-encounter retry, and reply-complexity suites added 14 passing tests. Workspace TypeScript and all 284 generated artifact comparisons passed.

## Independent replies and review

On the first draft revision, the signed reply “I had a good time. I would love to meet them again.” reached people-search intake and saved zero feedback for the sender. With the bounded pair route, the same input saved one consent flag after receipt of the exact feedback prompt. The comma-joined form also saved one flag. A question, a later reference to a cousin and a direct request to find a climbing partner saved no repeat feedback. The serving path checks the signed prompt receipt and the completed pair's current opportunity before recording feedback. All 14 selected signed wording and receipt cases passed after this change.

A disposable Friendship service recorded one affirmative reply from each synthetic adult and ignored the replay of each reply. The review worker submitted the pair's second-encounter packet to Surplus Intelligence `gpt-6-luna` with `review-judge-v8`, temperature 0 and low reasoning effort. One request returned HTTP 200 and cost 38 micro-USD. PostgreSQL recorded one adult `approve` verdict from `review_judge` and zero repeat messages before approval. Both participants then provided new signed booking replies. PostgreSQL recorded the first booking at Transmitter Park and the second at McCarren Park. Delivery went to a recording adapter. The disposable database was removed after the run.

The live sample contains one reviewed candidate. Case A of LT-CORE-20 and staged carrier delivery require separate acceptance evidence.
