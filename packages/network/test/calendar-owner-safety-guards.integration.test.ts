import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { HOUR, publicAppId, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { NetworkService } from "../service/service.ts";
import { START } from "./mini.ts";

const T = 60_000;
const TURN_SECRET = "synthetic-calendar-owner-safety-turn-secret-0123456789";

describe.skipIf(!pgAvailable)("currentCalendarOwner safety, quarantine, minor-signal, age-conflict, and age-check-fail guards (PG 16)", () => {
  let dbUrl = "";
  let sql: SQL;

  beforeAll(async () => {
    dbUrl = await migratedDb("calendar_owner_safety_guards");
    sql = new SQL(dbUrl);
  }, T);

  afterAll(async () => {
    await sql?.close();
    if (dbUrl) await dropDb(dbUrl);
  });

  test("refuses calendarSchedulingOwner on staff hold, quarantine, report carryover, minor signal, age conflict, valid verify:age:fail, and age_check_carryovers while allowing expired/future facets", async () => {
    const clock = new SimClock(START);
    const service = new NetworkService({
      url: dbUrl,
      clock,
      photoStorage: null,
      log: () => {},
      notify: false,
      env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: TURN_SECRET },
      networks: [{ id: "love:nyc", matchingEnabled: false }],
    });
    await service.start();
    try {
      const rt = service.runtimes.get("love:nyc")!;

      const enableCalendarFor = async (e164: string, firstName: string) => {
        const joined = await service.accounts.join(APPS.love, { e164, personId: null }, {
          firstName,
          age: 30,
          homeCity: "nyc",
          consent: { sms: true, wording: APPS.love.consent.text },
        });
        expect(joined.ok).toBe(true);
        if (!joined.ok) throw new Error("join failed");
        const turnReq: TurnRequest = {
          app: publicAppId("love"),
          from: e164,
          messageId: `cal-optin-${e164}`,
          text: "CALENDAR",
          channel: "blooio",
          transport: "imessage",
          receivedAt: clock.now(),
          to: null,
        };
        const body = JSON.stringify(turnReq);
        const headers = await svcSign(TURN_SECRET, {
          method: "POST",
          path: TURN_PATH,
          id: turnReq.messageId,
          body,
          nowS: Math.floor(clock.now() / 1000),
        });
        const res = await service.fetch(new Request(`http://localhost${TURN_PATH}`, { method: "POST", headers, body }));
        expect(res.status).toBe(200);
        const owner = await rt.calendarSchedulingOwner(e164, joined.membership.memberId);
        expect(owner).toEqual({ app: "love", personId: joined.membership.personId, memberId: joined.membership.memberId });
        return joined.membership;
      };

      // 1. Active staff safety hold
      const heldPhone = "+12125550901";
      const held = await enableCalendarFor(heldPhone, "HoldUser");
      await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
        values (${held.personId}::uuid, 'love', gen_random_uuid(), ${new Date(clock.now())})`;
      expect(await rt.calendarSchedulingOwner(heldPhone, held.memberId)).toBeUndefined();

      // 2. Active safety quarantine
      const qPhone = "+12125550902";
      const quarantined = await enableCalendarFor(qPhone, "QuarantineUser");
      await service.accounts.recordSafetyQuarantine(quarantined.personId, "safety_review", "love", "case-cal-1", clock.now());
      expect(await rt.calendarSchedulingOwner(qPhone, quarantined.memberId)).toBeUndefined();

      // 3. Report safety carryover
      const rcPhone = "+12125550903";
      const carryover = await enableCalendarFor(rcPhone, "CarryoverUser");
      await sql`insert into platform.report_safety_carryovers (app_id, origin_runtime_id, report_id, person_id)
        values ('love', 'love:nyc', 'report-cal-1', ${carryover.personId}::uuid)`;
      expect(await rt.calendarSchedulingOwner(rcPhone, carryover.memberId)).toBeUndefined();

      // 4. Open minor signal
      const msPhone = "+12125550904";
      const minorSig = await enableCalendarFor(msPhone, "MinorSigUser");
      await sql`insert into platform.person_minor_signals (person_id, at)
        values (${minorSig.personId}::uuid, ${new Date(clock.now())})`;
      expect(await rt.calendarSchedulingOwner(msPhone, minorSig.memberId)).toBeUndefined();

      // 5. Conflicting ages (30 then 24 -> ageConflict)
      const acPhone = "+12125550905";
      const ageConf = await enableCalendarFor(acPhone, "AgeConflictUser");
      const ageConfPerson = (await service.accounts.personFor(acPhone))!;
      await service.accounts.recordAge(acPhone, ageConfPerson, 24);
      expect(await rt.calendarSchedulingOwner(acPhone, ageConf.memberId)).toBeUndefined();

      // 6. Expired/future verify:age:fail does NOT block, but active confirmed staff verify:age:fail DOES block
      const afPhone = "+12125550906";
      const ageFail = await enableCalendarFor(afPhone, "AgeFailUser");
      await rt.scoped(async tx => {
        await tx`insert into network.facets (id, app_id, member_id, kind, value, tags, status, privacy_scope, source, provenance, valid_from, valid_to)
          values
            (${`${ageFail.memberId}:verify:age:expired`}, 'love', ${ageFail.memberId}, 'fact', 'expired fail',
             array['verify:age:fail']::text[], 'confirmed', 'agent_private', 'staff', 'vouched',
             ${new Date(clock.now() - 4 * HOUR)}, ${new Date(clock.now() - HOUR)}),
            (${`${ageFail.memberId}:verify:age:future`}, 'love', ${ageFail.memberId}, 'fact', 'future fail',
             array['verify:age:fail']::text[], 'confirmed', 'agent_private', 'staff', 'vouched',
             ${new Date(clock.now() + HOUR)}, null)`;
      });
      expect(await rt.calendarSchedulingOwner(afPhone, ageFail.memberId)).toEqual({
        app: "love",
        personId: ageFail.personId,
        memberId: ageFail.memberId,
      });
      await rt.scoped(async tx => {
        await tx`insert into network.facets (id, app_id, member_id, kind, value, tags, status, privacy_scope, source, provenance, valid_from)
          values (${`${ageFail.memberId}:verify:age`}, 'love', ${ageFail.memberId}, 'fact', 'active fail',
           array['verify:age:fail']::text[], 'confirmed', 'agent_private', 'staff', 'vouched', ${new Date(clock.now())})`;
      });
      expect(await rt.calendarSchedulingOwner(afPhone, ageFail.memberId)).toBeUndefined();

      // 7. Age-check carryover
      const accPhone = "+12125550907";
      const ageCarry = await enableCalendarFor(accPhone, "AgeCarryUser");
      await rt.scoped(async tx => {
        await tx`insert into platform.age_check_carryovers (person_id, app_id)
          values (${ageCarry.personId}::uuid, 'love')`;
      });
      expect(await rt.calendarSchedulingOwner(accPhone, ageCarry.memberId)).toBeUndefined();
    } finally {
      await service.close();
    }
  }, T);
});
