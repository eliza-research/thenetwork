import { afterAll, describe, expect, test } from "vitest";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { HOUR, SimClock } from "../../packages/core/src/index.ts";
import { NetworkService } from "../../packages/network/service/service.ts";
import { dropTestDb, pgAvailable, testDb } from "../../apps/observatory/test/pg.ts";
import { collectNetwork, runtimeProbe } from "./ops.ts";

describe.skipIf(!pgAvailable)("ops event city scope (Postgres)", () => {
  afterAll(async () => { await dropTestDb(); });

  test("a sibling city probe does not recount another city's safety and review events", async () => {
    const now = Date.UTC(2026, 11, 14, 12);
    const url = await testDb();
    const sql = new SQL(url);
    const service = new NetworkService({ url, clock: new SimClock(now), env: { PLATFORM_ENV: "dev" }, notify: false, log: () => {},
      networks: [{ id: "ntwrk:nyc", matchingEnabled: false }, { id: "ntwrk:sf", matchingEnabled: false }] });
    try {
      await sql.begin(async tx => {
        await tx`select set_config('app.app_id', 'ntwrk', true)`;
        await tx`insert into network.members (app_id, id, home_city) values ('ntwrk', 'ops-sf-member', 'sf'), ('ntwrk', 'ops-nyc-member', 'nyc')`;
        await tx`insert into network.opportunities (app_id, id, kind, state, source, city, objective)
          values ('ntwrk', 'ops-sf-opp', 'intro', 'IN_REVIEW', 'engine', 'sf', 'friendship'),
                 ('ntwrk', 'ops-nyc-opp', 'intro', 'IN_REVIEW', 'engine', 'nyc', 'friendship')`;
        const at = new Date(now - HOUR);
        await tx`insert into network.events (app_id, at, actor_type, type, payload) values
          ('ntwrk', ${at}, 'admin', 'safety_action', ${tx.json({ action: "hold", memberId: "ops-sf-member" })}),
          ('ntwrk', ${at}, 'admin', 'safety_action', ${tx.json({ action: "ban", memberId: "ops-nyc-member" })}),
          ('ntwrk', ${at}, 'engine', 'minor_after_contact', ${tx.json({ memberId: "ops-sf-member" })}),
          ('ntwrk', ${at}, 'engine', 'review_expired', ${tx.json({ oppId: "ops-sf-opp" })}),
          ('ntwrk', ${at}, 'engine', 'review_expired', ${tx.json({ oppId: "ops-nyc-opp" })})`;
      });
      const nyc = await collectNetwork(runtimeProbe(service.runtimes.get("ntwrk:nyc")!), now);
      const sf = await collectNetwork(runtimeProbe(service.runtimes.get("ntwrk:sf")!), now);
      expect(nyc.error).toBeUndefined();
      expect(sf.error).toBeUndefined();
      expect(nyc.reviewExpired24h).toBe(1);
      expect(nyc.safety24h).toMatchObject({ minorAfterContact: 0, holds: 0, bans: 1 });
      expect(sf.reviewExpired24h).toBe(1);
      expect(sf.safety24h).toMatchObject({ minorAfterContact: 1, holds: 1, bans: 0 });
    } finally {
      await service.close();
      await sql.close();
    }
  }, 120_000);
});
