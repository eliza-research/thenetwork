# Signed venue rerank

The Friendship signed turn accepted one of the offered times and booked a venue from the current eligible shortlist. The fixture used two synthetic verified adults, five synthetic cafes, the ordinary `/internal/turn` route, disposable PostgreSQL, and the dry-run carrier. The service seed was 1. PostgreSQL used the fixture clock.

## Before and after

On `develop` `b6cd2b9c`, the same signed fixture confirmed the usual map venue and made zero model requests. With the serving change, a controlled model selected a different cafe from the five eligible choices. The signed confirmation, the saved opportunity and the meetup all named that cafe. Replaying the same signed message returned the original response without another model request.

The signed controls cover one eligible venue, an unknown model ID, provider HTTP 503, a truncated response, a cafe that closes during ranking, and a selected venue with no eligible backup. A peer's real signed STOP reaches the consent ledger while the ranking request is open. The opportunity closes and the other member receives neither the peer's name nor a booked venue.

## Live provider check

Revision `9c8cced2a` passed the signed fixture with one Surplus `gpt-6-luna` request. The provider returned HTTP 200, 424 input tokens, 86 output tokens and a reported cost of USD 0.000026. The signed response and both saved records used the venue ID in the provider's response. The replay made zero further requests. The model received synthetic venue records and no fixture phone numbers. This was one synthetic booking, with no live carrier delivery.

The venue rank uses low reasoning effort, a 600-token limit, a 2,500 ms deadline and at most one provider request. The current catalog and the whole roster's carrier consent are checked around the model call. The signed route and the provider fixture are hand-written. All 284 generated comparisons passed on the serving revision `a28eb5e39`.

### Replay

Use Node 26 and a disposable loopback PostgreSQL server. Set `OBSERVATORY_PG_PORT` for that server and export the Surplus API key before running the live check.

```bash
pnpm run live-test run --only LT-CORE-06 --phase 0 \
  --state runs/venue-qualification.json --log-dir runs/venue-qualification \
  --budget-usd 0.20 --max-requests 5 --json
```

The old Phase 1 probe could record a pass from a generic model request and deterministic venue fallback. The Phase 0 case selects named signed fixtures. A run where Vitest selected zero tests exited 0, and the runner recorded a failure with zero provider requests. Each fixture passes only after the signed reply, the saved booking, the meetup and the durable venue event agree on the model-selected venue.

The first signed run `lt-d0c8e9a5` used one Surplus `gpt-6-luna` request with five synthetic New York venues. The request returned HTTP 200, 424 input tokens, 50 output tokens and a reported cost of USD 0.000020. The signed turn replay and a second invocation each made zero model requests. Both invocations ended with zero fixture databases.

On December 3, run `lt-03ce1762` passed for NYC, SF, LA, Chicago and Miami. All five Surplus requests used `gpt-6-luna` and returned HTTP 200. They used 2,301 input and 487 output tokens and cost USD 0.000142 in total. Each request contained only its city's eligible seed shortlist and synthetic inputs. All five signed replays and the 25-point clear-winner control made zero additional requests. Resuming the same run made zero requests and kept all five receipts. No fixture database remained.

The city cases used local pre-seeded bookings with matching disabled. The four waitlist cities retain their launch status. The runner records `manual_pending` for the venue replacement criterion.

The final runner controls passed 197 signed venue and external-matchmaking tests and 39 core and live-test runner tests. The budget control refused to start the five-city probe with capacity for four requests. Root TypeScript passed.

A separate core test confirmed one model call at a 24-point gap and zero additional calls at a 25-point gap. The approved venue model asks for a spot or pause on the third rejection. It allows two replacement offers after the initial suggestion. The acceptance checklist still asks for three replacements. The staged carrier receipt and the replacement criterion remain open. [Venue lifecycle](../../spec/models/venue_lifecycle.md#L1069-L1079)

All 191 selected signed venue and external-matchmaking cases passed against disposable PostgreSQL. The core and live-test runner suites passed all 38 tests. Root TypeScript and all 284 generated comparisons passed. The signed fixture, live-test runner and venue event field are hand-written.

### Clear winner through signed booking

The two eligible New York fixture venues scored exactly 25 points apart after the service reloaded the catalog. The signed reply and saved meetup used the higher-scoring venue. The other venue remained the backup. The durable venue event recorded a deterministic choice. The first signed reply and its exact replay made zero model requests. The fixture database was removed.

On December 3, merge tree `aa57d93e` with develop `511529252` passed six signed cutoff, catalog and consent controls. Root TypeScript and all 286 generated comparisons passed.

```bash
pnpm exec vitest run --configLoader runner --no-cache --project integration \
  packages/network/test/probe-offered-slots.integration.test.ts --testNamePattern 'clear winner'
```

### Five signed city catalogs

On December 3, the three selected venue controls passed on `03035c9f8`. That fixture mounted New York only. Five new cases mounted each local Friendship network with matching disabled, then used a pre-seeded reviewed probe with two synthetic verified adults. The four additional cities remain on the launch waitlist.

Each case checked the five eligible city seed IDs in the controlled ranker's request. The fixture refreshed the local catalog timestamps and used noon in the city's time zone. The model fixture chose the second venue. The signed reply, saved opportunity, meetup and durable venue event agreed on its ID. An exact signed replay returned the original response and made zero additional model requests. The run used real loopback HTTP and disposable PostgreSQL 16.15, service seed 1, a controlled `gpt-6-luna` transport fixture and a dry-run carrier. It made zero external model or carrier requests.

```bash
pnpm exec vitest run --configLoader runner --no-cache --project integration --maxWorkers=1 \
  packages/network/test/probe-offered-slots.integration.test.ts --testNamePattern 'signed Friendship venue ranks'
```

## Consent during booking save

With the old runtime `743cc972`, a signed STOP committed while PostgreSQL held a separate booking transaction on its state row. The signed response and replay withheld the booking details. Two proposal messages and a meetup still remained in the database.

The booking and global STOP now use the existing person-phone binding lock. The booking takes the lock during its save transaction, checks the same signed sender and app roster against current consent, and then saves the booking and replies. If STOP committed first, the transaction rolls back the tentative state and messages. The signed inbox returns its unresolved-turn result. An exact replay makes no further model request.

The same PostgreSQL test at `4656b2b7` left zero proposal messages, zero venue notices and no meetup. A real Surplus request on that revision still completed a synthetic booking and exact replay with one HTTP 200 response, 424 input tokens, 73 output tokens and USD 0.000024 reported cost. The provider call occurred before the booking transaction.

Three additional PostgreSQL controls held the real advisory key while the bound carrier, unbound carrier or web STOP ran. The old writers committed while the key was held. The current writers waited, then wrote exactly one opt-out. The web hook read the committed opt-out when it started. The existing phone-move check still passed.
