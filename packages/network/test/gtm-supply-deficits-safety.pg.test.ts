import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { seedCity } from "../db/city-seed.ts";
import { queryGtmSupplyDeficits } from "../service/gtm-bridge.ts";

const NOW_MS = Date.UTC(2026, 10, 15, 18, 0, 0);
const NOW_DATE = new Date(NOW_MS);

describe.skipIf(!pgAvailable)("queryGtmSupplyDeficits safety quarantine, failed age-check, app.age_as_of, and ticket owner eligibility (PG 16)", () => {
  let dbUrl = "";
  let sql: SQL;

  beforeAll(async () => {
    dbUrl = await migratedDb("gtm_deficits_safety");
    sql = new SQL({ url: dbUrl, max: 5 });
    await seedCity(sql, "nyc");
    await seedCity(sql, "sf");
  }, 60_000);

  afterAll(async () => {
    await sql?.close();
    if (dbUrl) await dropDb(dbUrl);
  });

  async function seedAdult(
    appId: "love" | "friendship" | "career" | "ntwrk",
    memberId: string,
    city: string,
    opts: {
      age?: number;
      birthDate?: number;
      birthLower?: number;
      birthUpper?: number;
      birthYoungest?: number;
      optedOut?: boolean;
      tag?: string;
    } = {},
  ): Promise<string> {
    const personId = randomUUID();
    const age = opts.age ?? 28;
    await sql`
      insert into platform.people (id, phone_hash, lowest_age, birth_date, birth_lower, birth_upper, birth_youngest, created_at)
      values (
        ${personId}::uuid,
        ${`ph_${memberId}_${personId.slice(0, 8)}`},
        ${age},
        ${opts.birthDate ?? null},
        ${opts.birthLower ?? null},
        ${opts.birthUpper ?? null},
        ${opts.birthYoungest ?? null},
        ${NOW_DATE}
      )
    `;
    await sql.begin(async tx => {
      await tx`select set_config('app.app_id', ${appId}, true), set_config('app.current_app', ${appId}, true)`;
      await tx`
        insert into network.members (app_id, id, person_id, name, home_city, account_status, opted_out, age)
        values (${appId}, ${memberId}, ${personId}::uuid, ${memberId}, ${city}, 'active', ${opts.optedOut ?? false}, ${age})
      `;
      if (opts.tag) {
        await tx`
          insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, status)
          values (${appId}, ${`${memberId}:tag`}, ${memberId}, 'interest', ${opts.tag}, ${tx.array([opts.tag], "TEXT")}, 'shareable', 'said', 'confirmed')
        `;
      }
    });
    return personId;
  }

  async function seedOpenTicket(appId: "love" | "friendship" | "ntwrk", id: string, city: string, memberId: string, personaId: string) {
    await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'love', true), set_config('app.current_app', 'love', true)`;
      await tx`
        insert into platform.external_sourcing_tickets (id, city, app_id, member_id, assigned_persona_id, state, created_at, updated_at)
        values (${id}, ${city}, ${appId}, ${memberId}, ${personaId}, 'scouting', ${NOW_DATE}, ${NOW_DATE})
      `;
    });
  }

  test("excludes quarantined, age_check_failed, valid verify:age:fail, age_check_carryovers, as-of minors, and ineligible sourcing ticket owners", async () => {
    // 1. SF love cohort: 4 eligible adults + 4 ineligible members -> must collapse below k=5 and be completely omitted!
    for (let i = 1; i <= 4; i++) {
      await seedAdult("love", `sf_clean_${i}`, "sf", { tag: "hiking" });
    }
    const sfQuarantined = await seedAdult("love", "sf_quarantined", "sf", { tag: "hiking" });
    await sql`
      insert into platform.person_safety_quarantine (person_id, reason, origin_app, active, created_at)
      values (${sfQuarantined}, 'safety_review', 'love', true, ${NOW_MS})
    `;
    await seedAdult("love", "sf_staff_age_fail", "sf", { tag: "hiking" });
    await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'love', true)`;
      await tx`
        insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, status, valid_from)
        values ('love', 'sf_staff_age_fail:verify:age', 'sf_staff_age_fail', 'fact', 'Age check failed', ${tx.array(["verify:age:fail"], "TEXT")}, 'agent_private', 'vouched', 'staff', 'confirmed', ${new Date(NOW_MS - 60_000)})
      `;
    });
    const sfCarryover = await seedAdult("love", "sf_age_carryover", "sf", { tag: "hiking" });
    await sql`
      insert into platform.age_check_carryovers (person_id, app_id)
      values (${sfCarryover}::uuid, 'love')
    `;
    // Born 2008-12-01 -> 17 on NOW_MS (2026-11-15), even though 18+ at wall-clock date (2026-12-22+)
    await seedAdult("love", "sf_asof_minor", "sf", {
      age: 18,
      birthDate: 20081201,
      birthLower: 20081201,
      birthUpper: 20081201,
      birthYoungest: 20081201,
      tag: "hiking",
    });

    // 2. NYC love cohort: 6 eligible adults (4 plain + 1 expired verify:age:fail + 1 non-staff chat spoof)
    //    plus 3 ineligible ticket owners (quarantined, valid verify:age:fail, opted-out).
    //    Tickets: 4 eligible + 3 ineligible = 7 raw open tickets, but only 4 eligible (< k=5) -> openTicketCount MUST be 0!
    for (let i = 1; i <= 4; i++) {
      await seedAdult("love", `nyc_clean_${i}`, "nyc", { tag: "coffee" });
      await seedOpenTicket("love", `tkt_nyc_clean_${i}`, "nyc", `nyc_clean_${i}`, "nyc-m");
    }
    await seedAdult("love", "nyc_expired_fail", "nyc", { tag: "coffee" });
    await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'love', true)`;
      await tx`
        insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, status, valid_from, valid_to)
        values ('love', 'nyc_expired_fail:verify:age', 'nyc_expired_fail', 'fact', 'Old age fail', ${tx.array(["verify:age:fail"], "TEXT")}, 'agent_private', 'vouched', 'staff', 'confirmed', ${new Date(NOW_MS - 3600_000)}, ${new Date(NOW_MS - 1000)})
      `;
    });
    await seedAdult("love", "nyc_chat_spoof", "nyc", { tag: "coffee" });
    await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'love', true)`;
      await tx`
        insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, status, valid_from)
        values ('love', 'nyc_chat_spoof:fake', 'nyc_chat_spoof', 'fact', 'Fake tag', ${tx.array(["verify:age:fail"], "TEXT")}, 'agent_private', 'said', 'chat', 'confirmed', ${new Date(NOW_MS - 60_000)})
      `;
    });

    const nycQuarantined = await seedAdult("love", "nyc_quarantined", "nyc", { tag: "coffee" });
    await sql`
      insert into platform.person_safety_quarantine (person_id, reason, origin_app, active, created_at)
      values (${nycQuarantined}, 'abuse', 'love', true, ${NOW_MS})
    `;
    await seedOpenTicket("love", "tkt_nyc_quarantined", "nyc", "nyc_quarantined", "nyc-m");

    await seedAdult("love", "nyc_active_fail", "nyc", { tag: "coffee" });
    await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'love', true)`;
      await tx`
        insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, status, valid_from)
        values ('love', 'nyc_active_fail:verify:age', 'nyc_active_fail', 'fact', 'Age check failed', ${tx.array(["verify:age:fail"], "TEXT")}, 'agent_private', 'vouched', 'staff', 'confirmed', ${new Date(NOW_MS - 60_000)})
      `;
    });
    await seedOpenTicket("love", "tkt_nyc_active_fail", "nyc", "nyc_active_fail", "nyc-m");

    await seedAdult("love", "nyc_opted_out", "nyc", { optedOut: true, tag: "coffee" });
    await seedOpenTicket("love", "tkt_nyc_opted_out", "nyc", "nyc_opted_out", "nyc-m");

    // 3. NYC friendship cohort: 4 clean + 1 with cross-app age_check_failed (via teen_age_failures_for_app) -> 4 < 5, omitted!
    for (let i = 1; i <= 4; i++) {
      await seedAdult("friendship", `fr_clean_${i}`, "nyc", { tag: "climbing" });
    }
    const frCrossFailPerson = await seedAdult("friendship", "fr_cross_fail", "nyc", { tag: "climbing" });
    await sql`
      insert into platform.age_check_carryovers (person_id, app_id)
      values (${frCrossFailPerson}::uuid, 'friendship')
    `;

    // 4. NYC ntwrk cohort: 5 clean adults + 5 eligible open tickets -> openTicketCount MUST be 5!
    for (let i = 1; i <= 5; i++) {
      await seedAdult("ntwrk", `nt_clean_${i}`, "nyc", { tag: "founders" });
      await seedOpenTicket("ntwrk", `tkt_nt_clean_${i}`, "nyc", `nt_clean_${i}`, "nyc-m");
    }

    const res = await queryGtmSupplyDeficits(sql, { nowMs: NOW_MS });

    // SF love (4 eligible) and NYC friendship (4 eligible) MUST be completely suppressed
    expect(res.deficits.find(d => d.city === "sf" && d.appId === "love")).toBeUndefined();
    expect(res.deficits.find(d => d.city === "nyc" && d.appId === "friendship")).toBeUndefined();

    // NYC love MUST count only the 6 eligible adults and suppress openTicketCount (4 eligible < k=5)
    const nycLove = res.deficits.find(d => d.city === "nyc" && d.appId === "love");
    expect(nycLove).toBeDefined();
    expect(nycLove!.activeAdults).toBe(6);
    expect(nycLove!.waitingAdults).toBe(6);
    expect(nycLove!.openTicketCount).toBe(0);

    // NYC ntwrk MUST count all 5 eligible adults and all 5 eligible open tickets
    const nycNtwrk = res.deficits.find(d => d.city === "nyc" && d.appId === "ntwrk");
    expect(nycNtwrk).toBeDefined();
    expect(nycNtwrk!.activeAdults).toBe(5);
    expect(nycNtwrk!.openTicketCount).toBe(5);

    // Also verify identical behavior under production network_service role with FORCE RLS
    const roleSql = Object.assign(
      ((strings: TemplateStringsArray, ...values: unknown[]) => sql(strings, ...values)) as unknown as SQL,
      {
        begin: <T>(run: (tx: SQL) => Promise<T>) =>
          sql.begin(async rawTx => {
            const tx = rawTx as unknown as SQL;
            await tx`set local role network_service`;
            return run(tx);
          }),
      },
    );
    const rlsRes = await queryGtmSupplyDeficits(roleSql, { nowMs: NOW_MS });
    expect(rlsRes.deficits.find(d => d.city === "sf" && d.appId === "love")).toBeUndefined();
    expect(rlsRes.deficits.find(d => d.city === "nyc" && d.appId === "friendship")).toBeUndefined();
    expect(rlsRes.deficits.find(d => d.city === "nyc" && d.appId === "love")).toMatchObject({
      activeAdults: 6,
      waitingAdults: 6,
      openTicketCount: 0,
    });
    expect(rlsRes.deficits.find(d => d.city === "nyc" && d.appId === "ntwrk")).toMatchObject({
      activeAdults: 5,
      openTicketCount: 5,
    });
  });
});
