# New York tearoom opening hours

The curated catalog gave two New York tearooms longer hours than their operators published. The correction updates both the seed and the existing curated rows. The [venue rule](../../spec/venueSelection.md) still requires 90 minutes before closing for a pair.

| Venue | Published local hours | Source |
| --- | --- | --- |
| Té Company West Village, 163 W 10th St | Tue–Fri 12:00–18:00. Sat–Sun 11:00–18:00. | [Té Company](https://tecompanytea.com/pages/west-village) |
| Cha-An, 230 E 9th St | Mon and Thu 14:00–20:00. Fri 14:00–21:00. Sat 12:00–21:00. Sun 12:00–19:00. | [Cha-An](https://www.chaanteahouse.com/story/) |

The same PostgreSQL-loaded ranker test initially failed four of six checks on `129b47b5`. It ranked Té Company on Monday at 14:00 and Thursday at 18:15, and Cha-An on Tuesday at 14:00. It excluded Té Company on Saturday at 11:15. The corrected catalog reversed those four outcomes. Both venues ranked at 15:00 Thursday before and after the change.

Migration `0116_nyc_tearoom_hours` corrected both stored schedules in a database seeded on the prior revision. An unrelated control and the two venues' closure and access fields kept their values. A second migration run applied no changes.

```sh
REQUIRE_PG=1 node node_modules/vitest/vitest.mjs run --configLoader runner --no-cache \
  --project integration --maxWorkers=1 packages/platform/test/venues-five-cities.pg.test.ts \
  packages/network/test/five-cities-venues-work-intro.test.ts
node --import tsx scripts/sim.ts --only five-city
node scripts/spec-snapshots.ts --check
```

The two suites passed 31 tests using disposable PostgreSQL. The five-city simulation passed 31 blocking gates with seed 42. The snapshot check compared 284 generated artifacts. The hour records and migration are hand-written. These deterministic checks used no model or venue provider. Physical venue access and the wider LT-EXT-17 review remain open.
