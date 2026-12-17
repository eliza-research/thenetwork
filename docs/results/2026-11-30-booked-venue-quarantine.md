# Booked venue swaps respect catalog quarantine

The signed Friendship booking flow saved a ranked fallback for a later venue
objection. It could reuse that fallback after the catalog quarantined it.
The swap now checks each stored candidate against the current venue authority
before it ranks the replacements. The check uses the same catalog and local
records as the day-of backup path. An explicit unusable catalog entry
disqualifies the candidate. An unlisted venue can still use its active
fallback record.

A failed catalog read leaves venue eligibility unknown. The requester gets
the existing prompt to name a public spot or pause. The service records the
objection and holds the current booking, pending candidates, and pivot count.
It sends no peer update. A later objection can retry after a successful read.
Known unusable candidates stay excluded for the rest of that suggestion round.

## Signed regression

The fixture used two synthetic members, a fixed clock, seed 1, signed
loopback HTTP, and disposable PostgreSQL. It used a scripted review verdict
and a simulated delivery adapter. It made zero model or venue-provider
requests.

| Revision | Result after the same second objection |
| --- | --- |
| `129b47b5` with the new test fixture | The first objection booked Garden Cafe. PostgreSQL then marked the next candidate, Next Cafe, `suspect_closed`. The second objection offered Next Cafe. |
| `7b73dab8` | The second objection chose Spare Cafe. Both stored venue IDs moved to Spare Cafe. The meeting time stayed fixed. The peer received one neutral update with the new place and time. The objection stayed private. |

The outage fixture makes the catalog read fail during the second objection.
At `68903b492` the request kept the booking but advanced its pivot count from
one to two, cleared its candidate list, and saved the pause state. The fix
preserved the exact saved suggestions and recorded the Garden Cafe objection
without notifying the peer. The same objection after a successful read
selected Next Cafe, with the original time and one neutral peer update.

## Catalog changes to allergy evidence

A booking can keep a candidate record from before the catalog corrects its
dietary data. In two signed requests at `7e445ed7`, the first objection booked
Garden Cafe and saved Next Cafe as the backup. PostgreSQL then cleared the
food hall's severe-allergy flag while it remained active. The next objection
still offered Next Cafe. This happened when the requester disclosed the
allergy in that objection and when the service had already recorded it.

The same requests now select Spare Cafe and keep the booked time. The service
reloads the latest record for each known candidate and checks it against the
current attendees' red lines before proposing or saving a replacement.
The peer receives one neutral notice. A catalog-backed severe-allergy
request requires an affirmative value in the current catalog. A cached
provider-only record can still serve an ordinary request under the prior
venue checks.

All 54 cases passed across the six venue, dispatch, and coordination test
files below, with zero skips. A fresh snapshot check matched all 284 generated
TypeScript and VibeLang artifacts.

## All-ages backup evidence

At `41aa1c56`, a name-only listing ranked for the teen pair. With the same
closure text, the coordinator moved the meetup to an unmarked venue, a
venue with a conflicting adult-place classification, or a venue withdrawn
by the catalog. It also refused a marked place with the permitted minimum
age of 13.

The corrected paths use the existing [all-ages rule](../../spec/friendIntroAge.md)
for ranking and backup selection. The same unsafe candidates no longer
replace the venue. An eligible marked backup at age 13 and a current
catalog-only backup each replace the venue in the deterministic coordinator
fixture. The same name-only listing remains eligible for the adult ranking
control. All 41 cases passed across the three local ranking, coordination,
and storage files. Both signed pivot and swap files passed all 30 cases
on disposable Postgres. The signed teen closure with a marked backup still
sent no relay. The targeted five-city Postgres catalog check also passed.

## Recheck

```sh
node node_modules/vitest/vitest.mjs run --configLoader runner --no-cache --project integration --maxWorkers=1 \
  packages/network/test/venue-swap-notice-claim.integration.test.ts \
  packages/network/test/venue-swap-deferred.test.ts \
  packages/network/test/meetup-pivot-notice-claim.integration.test.ts \
  packages/network/test/meetup-disruption-pivot-claim.integration.test.ts \
  packages/network/test/pass3-journeys-coordination.test.ts \
  packages/core/test/meetup-hardening.test.ts
node scripts/spec-snapshots.ts --check
```

The all-ages fixture runs in `packages/network/test/five-cities-venues-work-intro.test.ts`.
The other two local files are `packages/network/test/pass2-safety-and-perf.test.ts`
and `packages/core/test/meetup-hardening.test.ts`.

The [venue lifecycle model](../../spec/models/venue_lifecycle.md) sends the
member to the pause step when the third rejection uses the last pivot slot.
This patch applies that existing limit. LT-CORE-06 still needs a decision
about the manifest's three replacement examples and a separate live serving
receipt for the optional Top-5 rerank.
