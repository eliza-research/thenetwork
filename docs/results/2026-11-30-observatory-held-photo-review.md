# Observatory held photo review

This receipt covers the local HTTP and database checks for LT-OBS-07 on develop `129b47b5`. It uses the real Observatory and Network routes, a disposable PostgreSQL 16 database, and a fixed clock that starts at 17:00 UTC on November 22, 2026. The fixture uses three synthetic adult members, two held relay items, and one parked leak item.

| Action | Result |
| --- | --- |
| List both held queues and reject the parked leak item | Both queues return the fixture rows. PostgreSQL records `dropped_leak_review` for the rejected text. |
| Release a flagged photo before loading it | `409 photo_preview_required`. No release audit row or ready notice is written. |
| Load the flagged photo | `200` with the exact JPEG bytes and `Cache-Control: no-store`. The browser-facing response contains no review token. |
| Release at the five-minute preview deadline | `409 photo_preview_required`. The photo is still pending. |
| Load the photo again and confirm its release | `200`. The item becomes approved and the synthetic recipient gets one ready notice. |
| Preview the second photo, then reject it | A four-character reason returns `400`. The valid reason returns `200`, closes the item as rejected, and sends no ready notice. |
| Read PostgreSQL audit rows | Ten ordered `requested` and `result` rows record the three successful actions. The console and service record the same delegated staff identity. |

The new test drives signed member turns and authenticated staff HTTP. It uses a synthetic image, the simulated image-screen result, local image storage, and a signed loopback delivery receiver.

Run the named case with a disposable loopback Postgres instance configured through `OBSERVATORY_PG_PORT` and `OBSERVATORY_PG_DIR`.

```sh
node node_modules/vitest/vitest.mjs run --configLoader runner --no-cache --project integration --maxWorkers=1 packages/network/test/photo-relay.integration.test.ts -t 'LT-OBS-07'
```

The named case and the adjacent photo relay, staff audit order, held queue, and clock skew cases passed. The suites ran 26 tests across four files and removed their test databases. The staging walkthrough with a signed-in operator and a staged held item is still pending.
