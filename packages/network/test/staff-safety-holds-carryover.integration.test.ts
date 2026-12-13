import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { HOUR, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import type { AppId } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import {
  archivedReportSubject,
  carryReportRestrictions,
  dismissReportRestriction,
  holdFromArchivedReport,
} from "../service/report-safety-carryover.ts";
import { NetworkService } from "../service/service.ts";
import {
  checkStaffHoldProjection,
  currentStaffHold,
  liftStaffHold,
  lockStaffHoldOwner,
  recordCarriedTrustHold,
  recordStaffHold,
  StaffHoldStateChanged,
  writeStaffHold,
  type StaffHoldDecision,
} from "../service/staff-safety-holds.ts";
import { START } from "./mini.ts";

describe.skipIf(!pgAvailable)("staff safety holds and report safety carryover hardening (Postgres)", () => {
  let url = "";
  let sql: SQL;
  const clock = new SimClock(START + HOUR);
  const personId = randomUUID();
  const deletedPersonId = randomUUID();
  const ntwrkMemberId = "member-safety-ntwrk";
  const slopMemberId = "member-safety-slop";
  const origin = { app: "ntwrk" as const, runtime: "ntwrk:nyc" };

  const scoped = <T>(app: AppId, run: (tx: SQL) => Promise<T>) => sql.begin(async tx => {
    await tx.unsafe("set local role network_service");
    await tx`select set_config('app.app_id', ${app}, true)`;
    return run(tx);
  });

  beforeAll(async () => {
    url = await migratedDb("staff_safety_holds_carryover_hardening");
    sql = new SQL(url);
    const joinedAt = new Date(START);
    await sql`insert into platform.people (id, lowest_age, birth_date, birth_lower, birth_upper, birth_youngest)
      values (${personId}, 29, 19970415, 19970414, 19970415, 19970415)`;
    await sql`insert into platform.people (id, lowest_age, deleted_at)
      values (${deletedPersonId}, 31, ${joinedAt})`;
    await sql`insert into network.members (app_id, id, person_id, name, age, home_city, home_area, account_status, joined_at)
      values ('ntwrk', ${ntwrkMemberId}, ${personId}, 'Mara', 29, 'nyc', 'Chelsea', 'active', ${joinedAt}),
             ('slop', ${slopMemberId}, ${personId}, 'Mara', 29, 'nyc', 'Chelsea', 'active', ${joinedAt})`;
    await sql`insert into platform.memberships (person_id, app_id, member_id, state, joined_at)
      values (${personId}, 'ntwrk', ${ntwrkMemberId}, 'active', ${joinedAt}),
             (${personId}, 'slop', ${slopMemberId}, 'active', ${joinedAt})`;
  });

  afterAll(async () => {
    await sql?.close();
    if (url) await dropDb(url);
  });

  test("currentStaffHold, lockStaffHoldOwner, archivedReportSubject, and dismissReportRestriction fail closed without aborting the PostgreSQL 16 transaction on non-UUID person IDs, unknown apps, or NUL-byte tokens", async () => {
    await scoped("ntwrk", async tx => {
      expect(await currentStaffHold(tx, "ntwrk", "legacy-person-token")).toEqual({ local: null, global: null });
      expect(await currentStaffHold(tx, "ntwrk", `${personId}\u0000`)).toEqual({ local: null, global: null });
      expect(await currentStaffHold(tx, "unknown" as AppId, personId)).toEqual({ local: null, global: null });

      expect(await lockStaffHoldOwner(tx, "ntwrk", ntwrkMemberId, "not-a-uuid")).toBe(false);
      expect(await lockStaffHoldOwner(tx, "ntwrk", `${ntwrkMemberId}\u0000`, personId)).toBe(false);
      expect(await lockStaffHoldOwner(tx, "ntwrk", `${ntwrkMemberId}\ud800`, personId)).toBe(false);
      expect(await lockStaffHoldOwner(tx, "unknown" as AppId, ntwrkMemberId, personId)).toBe(false);

      expect(await archivedReportSubject(tx, origin, "rep_bad\u0000")).toBeUndefined();
      expect(await archivedReportSubject(tx, { app: "ntwrk", runtime: "nyc" }, "rep_1")).toBeUndefined();
      await expect(dismissReportRestriction(tx, origin, "rep_bad\u0000")).resolves.toBeUndefined();

      expect(await lockStaffHoldOwner(tx, "ntwrk", ntwrkMemberId, personId)).toBe(true);
      const [alive] = await tx<{ ok: number }[]>`select 1 as ok`;
      expect(alive?.ok).toBe(1);
    });
  });

  test("writeStaffHold and recordStaffHold reject invalid scopes, non-UUID identifiers, missing or deleted people, and out-of-range timestamps with StaffHoldStateChanged instead of PostgreSQL 23503, 22P02, or 22009 crashes", async () => {
    await scoped("ntwrk", async tx => {
      const now = clock.now();
      await expect(writeStaffHold(tx, personId, "unknown-app", randomUUID(), now)).rejects.toBeInstanceOf(StaffHoldStateChanged);
      await expect(recordStaffHold(tx, "ntwrk", ntwrkMemberId, personId, "slop", randomUUID(), now)).rejects.toBeInstanceOf(StaffHoldStateChanged);
      await expect(writeStaffHold(tx, personId, "*", "not-a-uuid", now)).rejects.toBeInstanceOf(StaffHoldStateChanged);
      await expect(writeStaffHold(tx, "not-a-uuid", "ntwrk", randomUUID(), now)).rejects.toBeInstanceOf(StaffHoldStateChanged);
      await expect(writeStaffHold(tx, randomUUID(), "ntwrk", randomUUID(), now)).rejects.toBeInstanceOf(StaffHoldStateChanged);
      await expect(writeStaffHold(tx, deletedPersonId, "ntwrk", randomUUID(), now)).rejects.toBeInstanceOf(StaffHoldStateChanged);

      for (const badAt of [253_402_300_800_000, now + 0.5, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        await expect(writeStaffHold(tx, personId, "ntwrk", randomUUID(), badAt)).rejects.toBeInstanceOf(StaffHoldStateChanged);
      }

      expect(await currentStaffHold(tx, "ntwrk", personId)).toEqual({ local: null, global: null });
      expect(await currentStaffHold(tx, "slop", personId)).toEqual({ local: null, global: null });
      const [alive] = await tx<{ ok: number }[]>`select 1 as ok`;
      expect(alive?.ok).toBe(1);
    });
  });

  test("checkStaffHoldProjection, liftStaffHold, and holdFromArchivedReport canonicalize uppercase UUID hex and reject malformed expected decisions cleanly", async () => {
    const now = clock.now();
    const upperGlobalDecision = randomUUID().toUpperCase();
    const upperArchivedDecision = randomUUID().toUpperCase();
    try {
      await scoped("ntwrk", tx => recordStaffHold(tx, "ntwrk", ntwrkMemberId, personId.toUpperCase(), "*", upperGlobalDecision, now));
      await scoped("slop", tx => checkStaffHoldProjection(tx, "slop", slopMemberId, personId.toUpperCase(), upperGlobalDecision, true));
      await scoped("ntwrk", tx => liftStaffHold(
        tx,
        "ntwrk",
        ntwrkMemberId,
        personId.toUpperCase(),
        { local: null, global: upperGlobalDecision },
        true,
      ));
      expect(await scoped("ntwrk", tx => currentStaffHold(tx, "ntwrk", personId))).toEqual({ local: null, global: null });
      expect(await scoped("slop", tx => currentStaffHold(tx, "slop", personId))).toEqual({
        local: null,
        global: upperGlobalDecision.toLowerCase(),
      });

      await scoped("slop", async tx => {
        await expect(liftStaffHold(tx, "slop", slopMemberId, personId, null as unknown as StaffHoldDecision, true)).rejects.toBeInstanceOf(
          StaffHoldStateChanged,
        );
        await expect(liftStaffHold(tx, "slop", slopMemberId, personId, { local: "bad-uuid", global: null }, true)).rejects.toBeInstanceOf(
          StaffHoldStateChanged,
        );
        await liftStaffHold(tx, "slop", slopMemberId, personId, { local: null, global: upperGlobalDecision.toLowerCase() }, true);
      });
      expect(await scoped("slop", tx => currentStaffHold(tx, "slop", personId))).toEqual({ local: null, global: null });

      await scoped("ntwrk", async tx => {
        await carryReportRestrictions(tx, origin, ntwrkMemberId, personId, ["rep_upper_case"]);
        await holdFromArchivedReport(tx, origin, "rep_upper_case", personId.toUpperCase(), "ntwrk", upperArchivedDecision, now);
        expect(await archivedReportSubject(tx, origin, "rep_upper_case")).toBeUndefined();
        expect(await currentStaffHold(tx, "ntwrk", personId)).toEqual({
          local: upperArchivedDecision.toLowerCase(),
          global: null,
        });
      });
    } finally {
      await sql`delete from platform.staff_safety_holds where person_id = ${personId}::uuid`;
      await sql`delete from platform.report_safety_carryovers where person_id = ${personId}::uuid`;
    }
  });

  test("carryReportRestrictions and recordCarriedTrustHold preserve active forget transactions on mismatched origin runtimes, NUL-byte report IDs, and out-of-range timestamps while binding app.age_as_of", async () => {
    const now = clock.now();
    try {
      await scoped("ntwrk", async tx => {
        await carryReportRestrictions(tx, { app: "ntwrk", runtime: "nyc" }, ntwrkMemberId, personId, ["rep_legacy_rt"]);
        await carryReportRestrictions(tx, { app: "ntwrk", runtime: "slop:nyc" }, ntwrkMemberId, personId, ["rep_cross_rt"]);
        await carryReportRestrictions(tx, origin, ntwrkMemberId, personId, []);
        await carryReportRestrictions(tx, origin, ntwrkMemberId, personId, [
          "rep_clean_1",
          "rep_nul\u0000",
          "rep_ctrl\u0007",
          "rep_surrogate\ud800",
          "",
          "rep_clean_1",
        ]);

        const rows = await tx<{ report_id: string }[]>`select report_id from platform.report_safety_carryovers
          where person_id = ${personId}::uuid order by report_id`;
        expect(rows.map(r => r.report_id)).toEqual(["rep_clean_1"]);

        for (const badAt of [253_402_300_800_000, now + 0.25, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
          await recordCarriedTrustHold(tx, "ntwrk", ntwrkMemberId, personId, badAt);
        }
        expect(await currentStaffHold(tx, "ntwrk", personId)).toEqual({ local: null, global: null });

        await tx`select set_config('app.age_as_of', 'not-a-timestamp', true)`;
        await recordCarriedTrustHold(tx, "ntwrk", ntwrkMemberId, personId, now);
        const [setting] = await tx<{ clock: string }[]>`select current_setting('app.age_as_of', true) as clock`;
        expect(setting?.clock).toBe(new Date(now).toISOString());
        const hold = await currentStaffHold(tx, "ntwrk", personId);
        expect(hold.local).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
      });
    } finally {
      await sql`delete from platform.staff_safety_holds where person_id = ${personId}::uuid`;
      await sql`delete from platform.report_safety_carryovers where person_id = ${personId}::uuid`;
    }
  });

  test("holdFromArchivedReport refuses scopes that do not cover origin.app so an archived report restriction cannot be deleted without replacement hold coverage", async () => {
    const now = clock.now();
    try {
      await scoped("ntwrk", tx => carryReportRestrictions(tx, origin, ntwrkMemberId, personId, ["rep_no_claim_window"]));

      await scoped("ntwrk", async tx => {
        await expect(holdFromArchivedReport(
          tx,
          origin,
          "rep_no_claim_window",
          personId,
          "slop",
          randomUUID(),
          now,
        )).rejects.toBeInstanceOf(StaffHoldStateChanged);
      });

      const [stillRestricted] = await scoped("ntwrk", tx => tx<{ staff_held: boolean; report_held: boolean }[]>`
        select staff_held, report_held from platform.matching_ages
        where app_id = 'ntwrk' and member_id = ${ntwrkMemberId}`);
      expect(stillRestricted).toEqual({ staff_held: false, report_held: true });
      expect(await scoped("slop", tx => currentStaffHold(tx, "slop", personId))).toEqual({ local: null, global: null });

      const globalDecision = randomUUID();
      await scoped("ntwrk", tx => holdFromArchivedReport(tx, origin, "rep_no_claim_window", personId, "*", globalDecision, now));
      const [replacedByHold] = await scoped("ntwrk", tx => tx<{ staff_held: boolean; report_held: boolean }[]>`
        select staff_held, report_held from platform.matching_ages
        where app_id = 'ntwrk' and member_id = ${ntwrkMemberId}`);
      expect(replacedByHold).toEqual({ staff_held: true, report_held: false });
      expect(await scoped("ntwrk", tx => archivedReportSubject(tx, origin, "rep_no_claim_window"))).toBeUndefined();
    } finally {
      await sql`delete from platform.staff_safety_holds where person_id = ${personId}::uuid`;
      await sql`delete from platform.report_safety_carryovers where person_id = ${personId}::uuid`;
    }
  });

  test("validOrigin accepts production NetworkService runtime origins including multi-colon runtime IDs while rejecting malformed empty or whitespace remainders", async () => {
    const now = clock.now();
    const service = new NetworkService({
      url,
      clock,
      log: () => {},
      photoStorage: null,
      notify: false,
      env: { PLATFORM_ENV: "dev" },
      networks: [{ id: "nyc" }, { id: "ntwrk:us:nyc" }],
    });
    try {
      const bareSpecRuntime = service.runtimes.get("ntwrk:nyc")!;
      const multiColonRuntime = service.runtimes.get("ntwrk:us:nyc")!;
      const bareOrigin = { app: bareSpecRuntime.app.id, runtime: bareSpecRuntime.id };
      const multiColonOrigin = { app: multiColonRuntime.app.id, runtime: multiColonRuntime.id };

      await scoped("ntwrk", async tx => {
        await carryReportRestrictions(tx, bareOrigin, ntwrkMemberId, personId, ["rep_prod_bare"]);
        await carryReportRestrictions(tx, multiColonOrigin, ntwrkMemberId, personId, [
          "rep_multi_dismiss",
          "rep_multi_hold",
        ]);

        expect(await archivedReportSubject(tx, bareOrigin, "rep_prod_bare")).toBe(personId);
        expect(await archivedReportSubject(tx, multiColonOrigin, "rep_multi_dismiss")).toBe(personId);
        expect(await archivedReportSubject(tx, multiColonOrigin, "rep_multi_hold")).toBe(personId);

        const [projected] = await tx<{ staff_held: boolean; report_held: boolean }[]>`
          select staff_held, report_held from platform.matching_ages
          where app_id = 'ntwrk' and member_id = ${ntwrkMemberId}`;
        expect(projected).toEqual({ staff_held: false, report_held: true });

        await dismissReportRestriction(tx, bareOrigin, "rep_prod_bare");
        await dismissReportRestriction(tx, multiColonOrigin, "rep_multi_dismiss");
        expect(await archivedReportSubject(tx, bareOrigin, "rep_prod_bare")).toBeUndefined();
        expect(await archivedReportSubject(tx, multiColonOrigin, "rep_multi_dismiss")).toBeUndefined();
        expect(await archivedReportSubject(tx, multiColonOrigin, "rep_multi_hold")).toBe(personId);

        const decisionId = randomUUID();
        await holdFromArchivedReport(tx, multiColonOrigin, "rep_multi_hold", personId, "ntwrk", decisionId, now);
        expect(await archivedReportSubject(tx, multiColonOrigin, "rep_multi_hold")).toBeUndefined();
        expect(await currentStaffHold(tx, "ntwrk", personId)).toEqual({ local: decisionId, global: null });

        for (const badRuntime of [":nyc", "ntwrk:", "ntwrk: ", "ntwrk::nyc", "ntwrk:nyc:", "ntwrk:us: nyc"]) {
          await carryReportRestrictions(tx, { app: "ntwrk", runtime: badRuntime }, ntwrkMemberId, personId, ["rep_bad_origin"]);
        }
        const badRows = await tx<{ report_id: string }[]>`select report_id from platform.report_safety_carryovers
          where person_id = ${personId}::uuid`;
        expect(badRows).toEqual([]);
      });
    } finally {
      await service.close();
      await sql`delete from platform.staff_safety_holds where person_id = ${personId}::uuid`;
      await sql`delete from platform.report_safety_carryovers where person_id = ${personId}::uuid`;
    }
  });
});
