import { afterAll, describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";

describe.skipIf(!pgAvailable)("vouching minor admission and cross-door lowest_age enforcement (Postgres)", () => {
  const urls: string[] = [];

  afterAll(async () => {
    for (const u of urls) await dropDb(u);
  });

  test("blocks member in evaluateSnapshotAccess and getStatusForPerson when platform.people.lowest_age is underage", async () => {
    const url = await migratedDb("vouching_minor_lowest_age");
    urls.push(url);
    const sql = new SQL(url);
    const clock = new SimClock(Date.UTC(2026, 11, 5, 16, 0, 0));
    const service = new NetworkService({
      url,
      clock,
      log: () => {},
      photoStorage: null,
      adapter: () => new DryRunAdapter(() => {}),
      env: { PLATFORM_ENV: "dev", NETWORK_VOUCHING_MODE: "soft_priority_vouch" },
      networks: [{ id: "friendship:nyc", matchingEnabled: true }],
      devMatching: ["friendship:nyc"],
    });
    await service.start();
    try {
      const appDef = APPS.friendship;
      const joined = await service.accounts.join(appDef, { e164: "+12125550701", personId: null }, {
        firstName: "Alex",
        age: 25,
        homeCity: "nyc",
        consent: { sms: true, wording: appDef.consent.text },
      });
      expect(joined.ok).toBe(true);
      const person = (await service.accounts.personFor("+12125550701"))!;
      const membership = (await service.people.getMembership(person.id, "friendship"))!;

      // Grant seed voucher first, then record an underage lowest_age on platform.people
      // (simulating cross-door underage evidence while the friendship member row still has age 25).
      await service.vouching.grantSeedVoucher({ personId: person.id, allowance: 5 });
      await sql`update platform.people set lowest_age = 16 where id = ${person.id}::uuid`;

      const status = await service.vouching.getStatusForPerson({
        personId: person.id,
        isAdult: true,
        mode: "soft_priority_vouch",
      });
      expect(status?.access).toMatchObject({
        canEnterMatching: false,
        tier: "blocked",
        priorityBoost: 0,
      });
      expect(status?.allowance).toMatchObject({
        eligibleToVouch: false,
        ineligibleReason: "under_age",
        remaining: 0,
      });

      const evaluated = await service.vouching.evaluateSnapshotAccess(
        sql,
        "friendship",
        {
          now: clock.now(),
          members: [{
            id: membership.memberId,
            name: "Alex",
            age: 25,
            homeCity: "nyc",
            state: "normal",
            prefs: {
              categoriesOptIn: ["social"],
              romanceOptIn: false,
              quietHours: [21, 9],
              formats: ["one_to_one"],
              maxTravelMinutes: 45,
              onlyWhenAsked: false,
            },
            joinedAt: clock.now() - 10_000,
            unansweredProactive: 0,
          }],
          facets: [],
          intents: [],
          presence: [{ memberId: membership.memberId, city: "nyc", type: "home", areas: ["chelsea"] }],
          edges: [],
          recentProposals: [],
        },
        "soft_priority_vouch",
      );
      expect(evaluated?.accessByMember.get(membership.memberId)).toMatchObject({
        canEnterMatching: false,
        tier: "blocked",
        priorityBoost: 0,
      });
    } finally {
      await service.close();
      await sql.close();
    }
  });
});
