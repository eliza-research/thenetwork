# Marketing venue closure identity

A closure report identifies one venue by catalog ID. A Marketing deal records its venue name and city. A shared name can refer to different locations in the same city. When a catalog city has multiple locations with the same display name, the bridge withholds those closure signals from deal updates.

| Stored fixture | Develop `129b47b5` | Corrected bridge |
| --- | --- | --- |
| Live deal for the open sibling of a closed venue | Deal moved to `closed_lost` and received closure notes | Deal stayed `live` and its notes stayed intact |
| Live deal for a uniquely named closed venue in its city | Deal moved to `closed_lost` | Deal moved to `closed_lost` and retained its closure evidence |

The same-input PostgreSQL proof used an active sibling whose name differed only in case, Unicode composition and surrounding whitespace. The integration test created the deals through authenticated Marketing HTTP, ran the exported closure sync against the real PostgreSQL bridge, and read both results back through HTTP. The same name in another city did not prevent the correctly identified closure. The conflicting sibling arrived in a later cursor batch. The bridge considers at most 100 ordered closure reports and keeps counts only for those reports. The sample used synthetic venues, no model and no external provider calls.

```sh
pnpm run design:build
REQUIRE_PG=1 node node_modules/vitest/vitest.mjs run --configLoader runner --no-cache \
  --project integration --maxWorkers=1 apps/marketing/test/marketing.integration.test.ts
pnpm run typecheck
node --import tsx scripts/sim.ts --only marketing
pnpm run spec:check-generated
```

All 47 Marketing integration tests passed on disposable PostgreSQL 16. The full workspace TypeScript check, targeted lint, all 15 Marketing simulation gates on seeds 1–4, and all 284 generated comparisons passed. Twilio, venue clickwrap, and Dub staging receipts remain open in [#854](https://github.com/eliza-research/thenetwork/issues/854).
