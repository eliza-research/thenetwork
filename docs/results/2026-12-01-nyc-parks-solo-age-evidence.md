# NYC Parks age evidence for solo recommendations

This check used the NYC Open Data Parks feed retrieved at 03:52 UTC on December 2, 2026. Both Harlem Run listings identify themselves as open to all ages in their descriptions. Their categories do not include the all-ages label. [Official feed](https://data.cityofnewyork.us/resource/w3wp-dpdi.json)

## Report from the official feed

The two request projections used the same order and 5,000-row limit. Both returned HTTP 200 and 617 rows. Adding descriptions increased the response from 260,120 to 580,555 bytes. The largest description was 2,973 characters. The response remained within the 8 MiB cap.

The comparison replayed the captured 580,555-byte response at its retrieval time. It used Node 26.13.0 and two disposable PostgreSQL databases. The normal schema migrations ran on each revision. The importer wrote as `network_public_event_ingest` and the reader selected as `network_service`.

| Result | Develop `129b47b5` | Fixed `8d9a7267` |
|---|---:|---:|
| Source rows | 617 | 617 |
| Published listings | 520 | 520 |
| Default listing data | Identical | Identical |
| All-ages solo evidence for listings 2183288 and 2183289 | Unset for both | True for both |
| Second publication at the same check time | Refused | Refused |

The importer replays used the real response bytes and made zero external requests. The description text stayed outside the catalog. The migration adds nullable, normalized evidence for the solo reader.

## Signed member turns

The same synthetic signed HTTP inputs ran through the real service and disposable PostgreSQL. All 51 cases passed on the fixed revision. Both official links reached a simulated 15-year-old in solo discovery. A source-stated 21+ minimum refused a 20-year-old. Explicit denial, a required guardian, and a conflicting minimum including “must be at least 18” refused the teen despite an all-ages category or statement. Donation amounts and plant counts stayed outside the age decision. No match request or opportunity was created. The default matching revision stayed unchanged.

The checked-in signed regression and five targeted neighboring integration cases passed on `8d9a7267`. Native TypeScript and the comparison of all 284 generated artifacts passed. An earlier candidate with the same catalog projection passed 77 broader neighboring integration tests. Staged release acceptance remains open.

```sh
node node_modules/vitest/vitest.mjs run --configLoader runner --no-cache --project integration --maxWorkers=1 packages/network/test/shared-agent.integration.test.ts
node node_modules/typescript/bin/tsc --noEmit -p .
pnpm run spec:check-generated
```

The receipt and test fixtures are hand-written. The importer, signed service and generated age rule produce the observed results. The check used synthetic member ages and made no model calls.

## December 3 minimum age follow-up

The official feed returned HTTP 200 at 08:34 UTC. It contained 616 rows. Six upcoming Senior Cardio Sculpt listings require participants to be 60 or older. The draft parser left all six minimums unset because the number was immediately followed by a plus sign. [Official NYC Parks feed](https://data.cityofnewyork.us/resource/w3wp-dpdi.json)

The same 576,006 response bytes ran through the importer on the draft combined with develop `511529252` before and after the fix. The response SHA-256 is `f3d79854fb3923817bbc83b7479dfae7857814dd5584dfcc07714932a1777c68`. Both replays published 519 listings. The default listing reads had the same hash. Neither run published a second copy at the same check time. After the fix, the solo catalog stored the minimum age of 60 for all six listings.

The signed service used the same event and time before and after the change. Before the fix, the member aged 20 received the class link. After the fix, that member still received an unrestricted event but did not receive the class link. The member aged 60 received the class link. The test created no match request or opportunity.

The signed service and public event age suites passed all 56 tests with disposable PostgreSQL. Workspace TypeScript and all 286 generated artifact comparisons passed. The replay used captured bytes and made no model calls. The staged signed acceptance remains open.
