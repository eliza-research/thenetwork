import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { HOUR, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { simulatedServiceJudge } from "../../engine/src/reviewJudge.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { seedCity } from "../db/city-seed.ts";
import { getAnonymizedSourcingDemand } from "../service/meetup-store.ts";
import { NetworkService } from "../service/service.ts";

const T = 60_000;
const START = Date.UTC(2026, 9, 14, 18, 0, 0);

describe.skipIf(!pgAvailable)("getAnonymizedSourcingDemand quarantine and failed age-check guards (PG 16)", () => {
  let dbUrl = "";
  let sql: SQL;

  beforeAll(async () => {
    dbUrl = await migratedDb("sourcing_demand_safety");
    sql = new SQL(dbUrl);
    await seedCity(sql, "nyc");
  }, T);

  afterAll(async () => {
    await sql?.close();
    if (dbUrl) await dropDb(dbUrl);
  });

  test("excludes active person_safety_quarantine, valid confirmed staff verify:age:fail, and age_check_carryovers from k-anonymity buckets while keeping expired/future facets and handling NaN minK", async () => {
    const clock = new SimClock(START);
    const svc = new NetworkService({
      url: dbUrl,
      clock,
      env: { PLATFORM_ENV: "dev" },
      networks: [{ id: "love:nyc" }],
      reviewJudge: simulatedServiceJudge({ exceptions: true }),
      notify: false,
      log: () => {},
    });
    await svc.start();
    try {
      const rt = svc.runtimeFor("love")!;
      const joinMember = async (suffix: string, name: string) => {
        const joined = await svc.accounts.join(APPS.love, { e164: `+121255508${suffix}`, personId: null }, {
          firstName: name,
          age: 28,
          homeCity: "nyc",
          neighborhood: "East Village",
          consent: { sms: true, wording: APPS.love.consent.text },
        });
        expect(joined.ok).toBe(true);
        if (!joined.ok) throw new Error("join failed");
        await svc.meetup.upsertSourcingTicket("love", {
          id: `tkt-safe-${suffix}`,
          city: "nyc",
          memberId: joined.membership.memberId,
          assignedPersonaId: "nyc-m",
          state: "scouting",
          nowMs: clock.now(),
        });
        return joined.membership;
      };

      // 4 eligible adult members (below k=5 floor on their own)
      for (let i = 1; i <= 4; i++) {
        await joinMember(`0${i}`, `Clean${i}`);
      }

      // 3 ineligible members: quarantined, active verify:age:fail, and age_check_carryovers
      const quarantined = await joinMember("11", "Quarantined");
      await svc.accounts.recordSafetyQuarantine(quarantined.personId, "safety_review", "love", "case-sd-1", clock.now());

      const activeFail = await joinMember("12", "ActiveFail");
      await rt.scoped(async tx => {
        await tx`
          insert into network.facets (id, app_id, member_id, kind, value, tags, status, privacy_scope, source, provenance, valid_from)
          values (${`${activeFail.memberId}:verify:age`}, 'love', ${activeFail.memberId}, 'fact',
            'Age check failed', array['verify:age:fail']::text[], 'confirmed', 'agent_private', 'staff', 'vouched',
            ${new Date(START - HOUR)})`;
      });

      const carryover = await joinMember("13", "Carryover");
      await rt.scoped(async tx => {
        await tx`
          insert into platform.age_check_carryovers (person_id, app_id)
          values (${carryover.personId}::uuid, 'love')`;
      });

      // Only 4 eligible adults exist; quarantined / failed-age-check rows must NOT push bucket to k>=5!
      expect(await getAnonymizedSourcingDemand(sql, "nyc", { nowMs: START })).toEqual([]);

      // Add a 5th eligible adult who only has expired and future verify:age:fail facets (must NOT be excluded)
      const fifth = await joinMember("05", "Clean5");
      await rt.scoped(async tx => {
        await tx`
          insert into network.facets (id, app_id, member_id, kind, value, tags, status, privacy_scope, source, provenance, valid_from, valid_to)
          values
            (${`${fifth.memberId}:verify:age:expired`}, 'love', ${fifth.memberId}, 'fact',
             'Expired age check failure', array['verify:age:fail']::text[], 'confirmed', 'agent_private', 'staff', 'vouched',
             ${new Date(START - 4 * HOUR)}, ${new Date(START - HOUR)}),
            (${`${fifth.memberId}:verify:age:future`}, 'love', ${fifth.memberId}, 'fact',
             'Future age check failure', array['verify:age:fail']::text[], 'confirmed', 'agent_private', 'staff', 'vouched',
             ${new Date(START + HOUR)}, null)`;
      });

      const demand = await getAnonymizedSourcingDemand(sql, "nyc", { nowMs: START });
      expect(demand).toHaveLength(1);
      expect(demand[0]?.openTicketCount).toBe(5);

      // Non-finite minK falls back safely to the k>=5 floor instead of producing NaN
      const nanMinKDemand = await getAnonymizedSourcingDemand(sql, "nyc", { minK: Number.NaN, nowMs: START });
      expect(nanMinKDemand).toHaveLength(1);
      expect(nanMinKDemand[0]?.openTicketCount).toBe(5);
    } finally {
      await svc.close();
    }
  }, T);
});
