import { describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { networkPack, resolveConfig } from "@thenetwork/engine";
import { localEmbed } from "../../engine/src/embed.ts";
import { slotOverlapScore } from "../../engine/src/scoring.ts";
import { World } from "../../engine/src/world.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { NetworkService } from "../service/service.ts";
import { loadSnapshot } from "../service/snapshot.ts";

describe("saved availability in the engine slot overlap", () => {
  test.skipIf(!pgAvailable)("the saved summary text does not add a day part the member did not save", async () => {
    const url = await migratedDb("saved_availability_slot_overlap");
    const sql = new SQL(url);
    const clock = new SimClock(Date.UTC(2026, 11, 14, 15, 0));
    const service = new NetworkService({
      url, clock, photoStorage: null, log: () => {}, env: { PLATFORM_ENV: "dev", CLEF_RATINGS: "off" },
      networks: [{ id: "ntwrk:nyc", matchingEnabled: false }],
    });
    try {
      await service.start();
      const app = APPS.ntwrk;
      const people = [
        { phone: "+12125550971", firstName: "Ana", input: { notes: "Saturday afternoon and Monday evening" } },
        { phone: "+12125550972", firstName: "Ben", input: { days: ["Saturday"], windows: ["evening"] } },
        { phone: "+12125550973", firstName: "Cy", input: { days: ["Monday"], windows: ["evening"] } },
        { phone: "+12125550974", firstName: "Dee", input: { notes: "Friday evening and Saturday morning" } },
        { phone: "+12125550975", firstName: "Eli", input: { days: ["Friday"], windows: ["morning"] } },
      ];
      const ids: string[] = [];
      const personIds: string[] = [];
      for (const p of people) {
        const invite = await service.accounts.invite(app, p.phone);
        const joined = await service.accounts.join(app, { e164: p.phone, personId: invite!.personId }, {
          firstName: p.firstName, age: 30, homeCity: "nyc", consent: { sms: true, wording: app.consent.text },
        });
        if (!joined.ok) throw new Error(`${p.firstName} did not join`);
        ids.push(joined.membership.memberId);
        personIds.push(invite!.personId);
      }
      const rt = service.runtimeFor("ntwrk", "nyc")!;
      await rt.unitOfWork(net => net.tick(clock.now()));
      for (const [i, p] of people.entries()) {
        const saved = await service.setMemberAvailability("ntwrk", personIds[i]!, service.accounts.phoneHash(p.phone), p.input);
        expect(saved.ok, p.firstName).toBe(true);
      }
      const [ana, ben, cy, dee, eli] = ids as [string, string, string, string, string];
      const rows = await sql<{ member_id: string; value: string; tags: string[] }[]>`select member_id, value, tags from network.facets
        where app_id='ntwrk' and kind='availability_pattern' and member_id in ${sql([ana, dee])} order by member_id`;
      expect(rows.map(r => r.value).sort()).toEqual([
        "Availability saved (afternoon:Sat, evening:Mon)",
        "Availability saved (evening:Fri, morning:Sat)",
      ]);

      const w = new World(await loadSnapshot(sql, clock.now(), { app: "ntwrk", city: "nyc" }), resolveConfig({ cities: ["nyc"] }), localEmbed, networkPack);
      expect({
        satAfternoonMonEveningWithSatEvening: slotOverlapScore(w, [ana, ben]),
        satAfternoonMonEveningWithMonEvening: slotOverlapScore(w, [ana, cy]),
        friEveningSatMorningWithFriMorning: slotOverlapScore(w, [dee, eli]),
      }).toEqual({
        satAfternoonMonEveningWithSatEvening: 0,
        satAfternoonMonEveningWithMonEvening: 0.5,
        friEveningSatMorningWithFriMorning: 0,
      });
    } finally {
      await service.close();
      await sql.close();
      await dropDb(url);
    }
  }, 120_000);
});
