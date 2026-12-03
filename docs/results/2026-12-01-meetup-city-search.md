# Meetup city discovery

The Marketing discovery API returned zero Meetup leads on develop `129b47b5` when the same authenticated request selected Meetup and the process had a configured access token. The old source query also used fields that Meetup removed. The fixture used disposable PostgreSQL 16 and a synthetic access token. It made no event changes.

| Check | Before | After at `03f9e6ec8` |
| --- | --- | --- |
| Identical New York request to `POST /api/discovery` | HTTP 200, zero Meetup leads, no source request | HTTP 200, one ranked Meetup lead, one GraphQL request, zero persisted rows |
| Identical Austin and London fixtures, compared with the first candidate `2b6aa236` | Zero results in each city | One result in each city |
| Contact text that crosses the display limit, compared with `2b6aa236` | The output retained a partial address | The output omitted the address |
| HTTP 200 with GraphQL errors | The old parser returned an empty list | The source reports a bounded error without provider-supplied text |

The live check ran the same discovery adapter against the [official Meetup GraphQL API](https://www.meetup.com/graphql/guide/). A test transport omitted the authorization header and sent one read per city with a result limit of one. New York, Austin, and London each returned HTTP 200 and one parsed result with a valid date and a nonzero aggregate RSVP count. The query selected no attendee identities or signup answers. The experiment retained aggregate receipts only. An authenticated staging read and the private Luma event trial remain open under [#854](https://github.com/eliza-research/thenetwork/issues/854).

Run the local checks with Node 26.13.0 and disposable PostgreSQL:

```sh
REQUIRE_PG=1 node node_modules/vitest/vitest.mjs run --configLoader runner --no-cache --project integration --maxWorkers=1 apps/marketing/test/marketing.integration.test.ts
pnpm run typecheck
pnpm run spec:check-generated
```

The full Marketing file passed 47 tests. Marketing TypeScript, lint on the three changed files, and all 284 generated TypeScript and VibeLang comparisons passed. The database stopped after the run. This change is hand-written. The run used no model, seed, or inference requests.
