import { randomUUID } from "node:crypto";
import { describe, expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import {
  createExchangeItem,
  exchangeMemberSafetyProblem,
  findIsoWakeupCandidates,
  handleExchangeStaff,
  writeExchangeStaffAudit,
  type ExchangeStaffDeps,
} from "../service/exchange-store.ts";
import type { ParsedExchangeDraft } from "../src/exchange.ts";

const NOW = Date.UTC(2026, 10, 15, 16, 0, 0);

const OFFER_DRAFT: ParsedExchangeDraft = {
  side: "offering",
  category: "items",
  subCategory: "items_free",
  mode: "free",
  title: "Free bouldering crash pad",
  summary: "Lightly used crash pad for pickup in Williamsburg.",
  city: "nyc",
  neighborhood: "Williamsburg",
  priceCents: 0,
  tags: ["interest:climbing"],
  sharedRoommateGenderPref: null,
  ttlMs: 7 * DAY,
};

const ISO_DRAFT: ParsedExchangeDraft = {
  side: "seeking",
  category: "items",
  subCategory: "items_free",
  mode: "iso",
  title: "Looking for climbing crash pad",
  summary: "Seeking a spare climbing crash pad in Williamsburg.",
  city: "nyc",
  neighborhood: "Williamsburg",
  priceCents: null,
  tags: ["interest:climbing"],
  sharedRoommateGenderPref: null,
  ttlMs: 7 * DAY,
};

async function scopedNtwrk<T>(sql: SQL, run: (tx: SQL) => Promise<T>): Promise<T> {
  return sql.begin(async rawTx => {
    const tx = rawTx as unknown as SQL;
    await tx`set local role network_service`;
    await tx`select set_config('app.app_id', 'ntwrk', true)`;
    return run(tx);
  });
}

describe.skipIf(!pgAvailable)("exchange-store safety authority, age-check fail, and ISO wakeup guards", () => {
  test("exchangeMemberSafetyProblem enforces confirmed staff verify:age:fail, cross-app carryover, bans, and report carryovers under FORCE RLS", async () => {
    const url = await migratedDb("exchange_safety_auth_problem");
    const sql = new SQL({ url, max: 4 });
    const nowDate = new Date(NOW);
    const pClean = randomUUID();
    const pChatSpoof = randomUUID();
    const pStaffAgeFail = randomUUID();
    const pCrossAppFail = randomUUID();
    const pReportHeld = randomUUID();
    const pBanned = randomUUID();

    try {
      await sql`
        insert into platform.people (id, phone_hash, lowest_age, created_at) values
          (${pClean}::uuid, 'ph_ex_clean', 29, ${nowDate}),
          (${pChatSpoof}::uuid, 'ph_ex_spoof', 29, ${nowDate}),
          (${pStaffAgeFail}::uuid, 'ph_ex_agefail', 29, ${nowDate}),
          (${pCrossAppFail}::uuid, 'ph_ex_crossfail', 29, ${nowDate}),
          (${pReportHeld}::uuid, 'ph_ex_repheld', 29, ${nowDate}),
          (${pBanned}::uuid, 'ph_ex_banned', 29, ${nowDate})
      `;
      await sql`
        insert into network.members (app_id, id, person_id, name, home_city, age) values
          ('ntwrk', 'mem_clean', ${pClean}::uuid, 'Clean', 'nyc', 29),
          ('ntwrk', 'mem_spoof', ${pChatSpoof}::uuid, 'Spoof', 'nyc', 29),
          ('ntwrk', 'mem_agefail', ${pStaffAgeFail}::uuid, 'AgeFail', 'nyc', 29),
          ('ntwrk', 'mem_crossfail', ${pCrossAppFail}::uuid, 'CrossFail', 'nyc', 29),
          ('love',  'love_crossfail', ${pCrossAppFail}::uuid, 'CrossFailLove', 'nyc', 29),
          ('ntwrk', 'mem_repheld', ${pReportHeld}::uuid, 'RepHeld', 'nyc', 29),
          ('ntwrk', 'mem_banned', ${pBanned}::uuid, 'Banned', 'nyc', 29)
      `;
      // Non-staff chat facet with verify:age:fail must NOT poison safety authority
      await sql`
        insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from) values
          ('ntwrk', 'mem_spoof:chat_fake', 'mem_spoof', 'fact', 'spoofed tag', ${sql.array(["verify:age:fail"], "TEXT")}, 'agent_private', 'said', 'chat', 0.9, 'confirmed', ${nowDate}),
          ('ntwrk', 'mem_agefail:verify:age', 'mem_agefail', 'fact', 'age check failed', ${sql.array(["verify:age:fail"], "TEXT")}, 'agent_private', 'vouched', 'staff', 1.0, 'confirmed', ${nowDate}),
          ('love',  'love_crossfail:verify:age', 'love_crossfail', 'fact', 'age check failed on love', ${sql.array(["verify:age:fail"], "TEXT")}, 'agent_private', 'vouched', 'staff', 1.0, 'confirmed', ${nowDate})
      `;
      await sql`
        insert into platform.report_safety_carryovers (app_id, origin_runtime_id, report_id, person_id)
        values ('ntwrk', 'ntwrk:nyc', 'rep-ex-1', ${pReportHeld}::uuid)
      `;
      await sql`
        insert into platform.bans (id, scope, person_id, phone_hash, reason, banned_by, at)
        values (${`ban_${randomUUID()}`}, 'person', ${pBanned}::uuid, 'ph_ex_banned', 'safety_ban', 'staff-1', ${nowDate})
      `;

      // Check under network_service role with FORCE RLS app_id='ntwrk'
      expect(await scopedNtwrk(sql, tx => exchangeMemberSafetyProblem(tx, pClean))).toBeUndefined();
      expect(await scopedNtwrk(sql, tx => exchangeMemberSafetyProblem(tx, pChatSpoof))).toBeUndefined();
      expect(await scopedNtwrk(sql, tx => exchangeMemberSafetyProblem(tx, pStaffAgeFail))).toBe("minor_signal");
      expect(await scopedNtwrk(sql, tx => exchangeMemberSafetyProblem(tx, pCrossAppFail))).toBe("minor_signal");
      expect(await scopedNtwrk(sql, tx => exchangeMemberSafetyProblem(tx, pReportHeld))).toBe("safety_held");
      expect(await scopedNtwrk(sql, tx => exchangeMemberSafetyProblem(tx, pBanned))).toBe("safety_held");
    } finally {
      await sql.close();
      await dropDb(url);
    }
  });

  test("handleExchangeStaff restore blocks owners with staff verify:age:fail or unresolved report safety carryovers", async () => {
    const url = await migratedDb("exchange_safety_auth_restore");
    const sql = new SQL({ url, max: 4 });
    const nowDate = new Date(NOW);
    const pAgeFail = randomUUID();
    const pReportHeld = randomUUID();
    const deps: ExchangeStaffDeps = {
      transaction: (_app, run) => scopedNtwrk(sql, run),
      writeAudit: writeExchangeStaffAudit,
      now: () => NOW,
    };
    const staffUser = {
      id: "staff-safety-1",
      roles: ["safety" as const],
      grants: [{ role: "safety" as const, app: "ntwrk" }],
      via: "token" as const,
    };

    try {
      await sql`
        insert into platform.people (id, phone_hash, lowest_age, created_at) values
          (${pAgeFail}::uuid, 'ph_rest_agefail', 28, ${nowDate}),
          (${pReportHeld}::uuid, 'ph_rest_repheld', 28, ${nowDate})
      `;
      await sql`
        insert into network.members (app_id, id, person_id, name, home_city, age) values
          ('ntwrk', 'mem_rest_agefail', ${pAgeFail}::uuid, 'AgeFail', 'nyc', 28),
          ('ntwrk', 'mem_rest_repheld', ${pReportHeld}::uuid, 'RepHeld', 'nyc', 28)
      `;
      const itemAgeFail = await scopedNtwrk(sql, tx => createExchangeItem(tx, {
        memberId: "mem_rest_agefail", memberAge: 28, qualityBand: "Q2Standard", draft: OFFER_DRAFT, now: NOW,
      }));
      const itemRepHeld = await scopedNtwrk(sql, tx => createExchangeItem(tx, {
        memberId: "mem_rest_repheld", memberAge: 28, qualityBand: "Q2Standard", draft: OFFER_DRAFT, now: NOW,
      }));
      expect(itemAgeFail.ok && itemRepHeld.ok).toBe(true);
      if (!itemAgeFail.ok || !itemRepHeld.ok) throw new Error("setup failed");

      await sql`update network.exchange_items set status = 'removed_safety' where id in (${itemAgeFail.item.id}::uuid, ${itemRepHeld.item.id}::uuid)`;
      await sql`
        insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
        values ('ntwrk', 'mem_rest_agefail:verify:age', 'mem_rest_agefail', 'fact', 'age check failed', ${sql.array(["verify:age:fail"], "TEXT")}, 'agent_private', 'vouched', 'staff', 1.0, 'confirmed', ${nowDate})
      `;
      await sql`
        insert into platform.report_safety_carryovers (app_id, origin_runtime_id, report_id, person_id)
        values ('ntwrk', 'ntwrk:nyc', 'rep-rest-1', ${pReportHeld}::uuid)
      `;

      const restoreAgeFail = await handleExchangeStaff(
        deps,
        new Request(`https://ops.ntwrk.party/exchange/${itemAgeFail.item.id}/restore`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reason: "Testing restore guard on failed age check" }),
        }),
        { app: "ntwrk", path: `/exchange/${itemAgeFail.item.id}/restore`, url: new URL(`https://ops.ntwrk.party/exchange/${itemAgeFail.item.id}/restore`), user: staffUser },
      );
      expect(restoreAgeFail?.status).toBe(409);
      expect(await restoreAgeFail?.json()).toEqual({ ok: false, error: "owner_not_adult" });

      const restoreRepHeld = await handleExchangeStaff(
        deps,
        new Request(`https://ops.ntwrk.party/exchange/${itemRepHeld.item.id}/restore`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reason: "Testing restore guard on report safety carryover" }),
        }),
        { app: "ntwrk", path: `/exchange/${itemRepHeld.item.id}/restore`, url: new URL(`https://ops.ntwrk.party/exchange/${itemRepHeld.item.id}/restore`), user: staffUser },
      );
      expect(restoreRepHeld?.status).toBe(409);
      expect(await restoreRepHeld?.json()).toEqual({ ok: false, error: "owner_ineligible" });
    } finally {
      await sql.close();
      await dropDb(url);
    }
  });

  test("findIsoWakeupCandidates excludes opted-out, age-check-failed, minor-signaled, safety-held, quarantined, and blocked seekers under FORCE RLS", async () => {
    const url = await migratedDb("exchange_safety_auth_iso_wakeup");
    const sql = new SQL({ url, max: 4 });
    const nowDate = new Date(NOW);
    const people = {
      offerer: randomUUID(),
      eligible: randomUUID(),
      optedOut: randomUUID(),
      ageFail: randomUUID(),
      minorSig: randomUUID(),
      quarantined: randomUUID(),
      edgeBlocked: randomUUID(),
      personBlocked: randomUUID(),
      reportHeld: randomUUID(),
      ageCarryover: randomUUID(),
    };

    try {
      for (const [k, pid] of Object.entries(people)) {
        await sql`insert into platform.people (id, phone_hash, lowest_age, created_at) values (${pid}::uuid, ${`ph_iso_${k}`}, 28, ${nowDate})`;
        await sql`insert into network.members (app_id, id, person_id, name, home_city, age) values ('ntwrk', ${`mem_${k}`}, ${pid}::uuid, ${k}, 'nyc', 28)`;
      }

      const offer = await scopedNtwrk(sql, tx => createExchangeItem(tx, {
        memberId: "mem_offerer", memberAge: 28, qualityBand: "Q2Standard", draft: OFFER_DRAFT, now: NOW,
      }));
      expect(offer.ok).toBe(true);
      if (!offer.ok) throw new Error("offer setup failed");

      for (const k of Object.keys(people).filter(x => x !== "offerer")) {
        const res = await scopedNtwrk(sql, tx => createExchangeItem(tx, {
          memberId: `mem_${k}`, memberAge: 28, qualityBand: "Q2Standard", draft: ISO_DRAFT, now: NOW,
        }));
        expect(res.ok).toBe(true);
      }

      // Apply disqualifications AFTER listings were created
      await sql`update network.members set opted_out = true where app_id = 'ntwrk' and id = 'mem_optedOut'`;
      await sql`
        insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
        values ('ntwrk', 'mem_ageFail:verify:age', 'mem_ageFail', 'fact', 'age check failed', ${sql.array(["verify:age:fail"], "TEXT")}, 'agent_private', 'vouched', 'staff', 1.0, 'confirmed', ${nowDate})
      `;
      await sql`insert into platform.person_minor_signals (person_id, at) values (${people.minorSig}::uuid, ${nowDate})`;
      await sql`
        insert into platform.person_safety_quarantine (person_id, reason, origin_app, active, created_at)
        values (${people.quarantined}, 'abuse', 'ntwrk', true, ${NOW})
      `;
      await sql`
        insert into network.edges (app_id, from_id, to_id, type, created_at)
        values ('ntwrk', 'mem_edgeBlocked', 'mem_offerer', 'blocked', ${nowDate})
      `;
      await sql`
        insert into platform.person_blocks (from_person, to_person, origin_app, at)
        values (${people.offerer}::uuid, ${people.personBlocked}::uuid, 'ntwrk', ${nowDate})
      `;
      await sql`
        insert into platform.report_safety_carryovers (app_id, origin_runtime_id, report_id, person_id)
        values ('ntwrk', 'ntwrk:nyc', 'rep-iso-1', ${people.reportHeld}::uuid)
      `;
      await sql`
        insert into platform.age_check_carryovers (person_id, app_id)
        values (${people.ageCarryover}::uuid, 'ntwrk')
      `;

      const wakeups = await scopedNtwrk(sql, tx => findIsoWakeupCandidates(tx, offer.item, NOW));
      expect(wakeups.map(w => w.seekerItem.memberId)).toEqual(["mem_eligible"]);
    } finally {
      await sql.close();
      await dropDb(url);
    }
  });
});
