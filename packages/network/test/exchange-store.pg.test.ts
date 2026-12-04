import { describe, expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import {
  countActiveExchangeItems,
  createExchangeItem,
  exchangeMemberSafetyProblem,
  handleExchangeStaff,
  renewExchangeItem,
  resolveExchangeMemberQualityBand,
  updateExchangeItemStatus,
  writeExchangeStaffAudit,
  type ExchangeStaffDeps,
} from "../service/exchange-store.ts";
import type { ParsedExchangeDraft } from "../src/exchange.ts";

const NOW = Date.UTC(2026, 10, 15, 16, 0, 0);

const BASE_DRAFT: ParsedExchangeDraft = {
  side: "offering",
  category: "items",
  subCategory: "items_free",
  mode: "free",
  title: "Spare climbing chalk bag",
  summary: "Clean chalk bag ready for pickup in Williamsburg.",
  city: "nyc",
  neighborhood: "Williamsburg",
  priceCents: 0,
  tags: ["interest:climbing"],
  sharedRoommateGenderPref: null,
  ttlMs: 7 * DAY,
};

describe.skipIf(!pgAvailable)("exchange-store Postgres hardening", () => {
  test("handleExchangeStaff rejects malformed percent-encoding with 400 and constrains restore to non-expired removed_safety items", async () => {
    const url = await migratedDb("exchange_store_staff");
    const sql = new SQL({ url, max: 4 });
    let now = NOW;
    const deps: ExchangeStaffDeps = {
      transaction: (_app, run) => sql.begin(tx => run(tx as unknown as SQL)),
      writeAudit: writeExchangeStaffAudit,
      now: () => now,
    };
    const staffUser = {
      id: "staff-safety-1",
      roles: ["safety" as const],
      grants: [{ role: "safety" as const, app: "ntwrk" }],
      via: "token" as const,
    };

    try {
      await sql`insert into network.members (app_id, id, name, home_city, age) values ('ntwrk', 'mem_ex_a', 'Alice', 'nyc', 28), ('ntwrk', 'mem_ex_b', 'Bob', 'nyc', 28)`;
      // 1. Malformed percent-encoding in :id returns 400 invalid_id (never unhandled URIError)
      const malformedRes = await handleExchangeStaff(
        deps,
        new Request("https://ops.ntwrk.party/exchange/%E0%A4%A/restore", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reason: "Checking malformed id" }),
        }),
        {
          app: "ntwrk",
          path: "/exchange/%E0%A4%A/restore",
          url: new URL("https://ops.ntwrk.party/exchange/%E0%A4%A/restore"),
          user: staffUser,
        },
      );
      expect(malformedRes?.status).toBe(400);
      expect(await malformedRes?.json()).toEqual({ ok: false, error: "invalid_id" });

      // Create two active items
      const createdA = await sql.begin(tx =>
        createExchangeItem(tx as unknown as SQL, {
          memberId: "mem_ex_a",
          memberAge: 28,
          qualityBand: "Q2Standard",
          draft: BASE_DRAFT,
          now,
        }),
      );
      expect(createdA.ok).toBe(true);
      if (!createdA.ok) throw new Error("expected createdA");

      const createdB = await sql.begin(tx =>
        createExchangeItem(tx as unknown as SQL, {
          memberId: "mem_ex_b",
          memberAge: 28,
          qualityBand: "Q2Standard",
          draft: { ...BASE_DRAFT, ttlMs: DAY },
          now,
        }),
      );
      expect(createdB.ok).toBe(true);
      if (!createdB.ok) throw new Error("expected createdB");

      const postMod = (id: string, action: "remove" | "restore", reason: string) =>
        handleExchangeStaff(
          deps,
          new Request(`https://ops.ntwrk.party/exchange/${id}/${action}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ reason }),
          }),
          {
            app: "ntwrk",
            path: `/exchange/${id}/${action}`,
            url: new URL(`https://ops.ntwrk.party/exchange/${id}/${action}`),
            user: staffUser,
          },
        );

      // 2. Restore on an active item is rejected (409 not_removed_safety)
      const restoreActive = await postMod(createdA.item.id, "restore", "Attempt restoring active item");
      expect(restoreActive?.status).toBe(409);
      expect(await restoreActive?.json()).toEqual({ ok: false, error: "not_removed_safety" });

      // 3. Close item A -> restore is rejected (409 not_removed_safety)
      await sql.begin(tx =>
        updateExchangeItemStatus(tx as unknown as SQL, createdA.item.ref, "mem_ex_a", "closed", now),
      );
      const restoreClosed = await postMod(createdA.item.id, "restore", "Attempt restoring closed item");
      expect(restoreClosed?.status).toBe(409);
      expect(await restoreClosed?.json()).toEqual({ ok: false, error: "not_removed_safety" });

      // 4. Safety-remove item B, then restore while unexpired -> succeeds (200)
      const removeB = await postMod(createdB.item.id, "remove", "Safety review hold");
      expect(removeB?.status).toBe(200);
      const restoreB = await postMod(createdB.item.id, "restore", "Cleared after safety review");
      expect(restoreB?.status).toBe(200);
      expect(await restoreB?.json()).toMatchObject({ ok: true, item: { id: createdB.item.id, status: "active" } });

      // 5. Safety-remove item B again, advance clock past expiry -> restore is rejected (409 expired)
      expect((await postMod(createdB.item.id, "remove", "Second safety hold"))?.status).toBe(200);
      now += 2 * DAY;
      const restoreExpired = await postMod(createdB.item.id, "restore", "Attempt restoring expired item");
      expect(restoreExpired?.status).toBe(409);
      expect(await restoreExpired?.json()).toEqual({ ok: false, error: "expired" });
    } finally {
      await sql.close();
      await dropDb(url);
    }
  });

  test("concurrent createExchangeItem calls serialize via pg_advisory_xact_lock and enforce probationary cap", async () => {
    const url = await migratedDb("exchange_store_lock");
    const sql = new SQL({ url, max: 6 });
    try {
      await sql`insert into network.members (app_id, id, name, home_city, age) values ('ntwrk', 'mem_ex_race', 'Race', 'nyc', 27)`;
      const results = await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          sql.begin(tx =>
            createExchangeItem(tx as unknown as SQL, {
              memberId: "mem_ex_race",
              memberAge: 27,
              qualityBand: "Q1Probationary",
              draft: { ...BASE_DRAFT, title: `Free item #${i + 1}` },
              now: NOW + i,
            }),
          ),
        ),
      );
      const okCount = results.filter(r => r.ok).length;
      const capBlocked = results.filter(r => !r.ok && r.reason === "tier_limit_or_category_blocked").length;
      expect(okCount).toBe(2);
      expect(capBlocked).toBe(4);
      expect(await countActiveExchangeItems(sql, "mem_ex_race")).toBe(2);
    } finally {
      await sql.close();
      await dropDb(url);
    }
  });

  test("handleExchangeStaff restore rechecks owner adult/standing/ban status and tier active-item cap", async () => {
    const url = await migratedDb("exchange_store_restore_recheck");
    const sql = new SQL({ url, max: 4 });
    const staffUser = {
      id: "staff-safety-recheck",
      roles: ["safety" as const],
      grants: [{ role: "safety" as const, app: "ntwrk" }],
      via: "token" as const,
    };
    const deps: ExchangeStaffDeps = {
      transaction: (_app, run) => sql.begin(tx => run(tx as unknown as SQL)),
      writeAudit: writeExchangeStaffAudit,
      now: () => NOW,
      qualityBandForMember: async (_tx, memberId) => memberId === "mem_ex_cap" ? "Q1Probationary" : "Q2Standard",
    };
    const postMod = (id: string, action: "remove" | "restore", reason: string) =>
      handleExchangeStaff(
        deps,
        new Request(`https://ops.ntwrk.party/exchange/${id}/${action}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reason }),
        }),
        {
          app: "ntwrk",
          path: `/exchange/${id}/${action}`,
          url: new URL(`https://ops.ntwrk.party/exchange/${id}/${action}`),
          user: staffUser,
        },
      );

    try {
      const bannedPersonId = "11111111-1111-4111-8111-111111111111";
      await sql`insert into platform.people (id, lowest_age, phone_hash) values (${bannedPersonId}::uuid, 29, ${"b".repeat(64)})`;
      await sql`
        insert into network.members (app_id, id, name, home_city, age, person_id)
        values
          ('ntwrk', 'mem_ex_minor', 'MinorNow', 'nyc', 28, null),
          ('ntwrk', 'mem_ex_banned', 'BannedNow', 'nyc', 29, ${bannedPersonId}::uuid),
          ('ntwrk', 'mem_ex_cap', 'CappedNow', 'nyc', 28, null)
      `;

      const minorItem = await sql.begin(tx =>
        createExchangeItem(tx as unknown as SQL, {
          memberId: "mem_ex_minor",
          memberAge: 28,
          qualityBand: "Q2Standard",
          draft: BASE_DRAFT,
          now: NOW,
        }),
      );
      const bannedItem = await sql.begin(tx =>
        createExchangeItem(tx as unknown as SQL, {
          memberId: "mem_ex_banned",
          memberAge: 29,
          qualityBand: "Q2Standard",
          draft: BASE_DRAFT,
          now: NOW,
        }),
      );
      const cappedItem = await sql.begin(tx =>
        createExchangeItem(tx as unknown as SQL, {
          memberId: "mem_ex_cap",
          memberAge: 28,
          qualityBand: "Q1Probationary",
          draft: BASE_DRAFT,
          now: NOW,
        }),
      );
      if (!minorItem.ok || !bannedItem.ok || !cappedItem.ok) throw new Error("expected seed items");

      expect((await postMod(minorItem.item.id, "remove", "Hold pending age review"))?.status).toBe(200);
      expect((await postMod(bannedItem.item.id, "remove", "Hold pending safety review"))?.status).toBe(200);
      expect((await postMod(cappedItem.item.id, "remove", "Hold pending review"))?.status).toBe(200);

      await sql`update network.members set age = 16 where app_id = 'ntwrk' and id = 'mem_ex_minor'`;
      const restoreMinor = await postMod(minorItem.item.id, "restore", "Attempt restore after age lowered");
      expect(restoreMinor?.status).toBe(409);
      expect(await restoreMinor?.json()).toEqual({ ok: false, error: "owner_not_adult" });

      await sql`insert into platform.bans (id, scope, person_id, phone_hash, reason, banned_by)
        values ('ban-ex-1', 'person', ${bannedPersonId}::uuid, ${"b".repeat(64)}, 'safety', 'staff')`;
      const restoreBanned = await postMod(bannedItem.item.id, "restore", "Attempt restore for banned owner");
      expect(restoreBanned?.status).toBe(409);
      expect(await restoreBanned?.json()).toEqual({ ok: false, error: "owner_ineligible" });

      for (let i = 0; i < 2; i++) {
        const fill = await sql.begin(tx =>
          createExchangeItem(tx as unknown as SQL, {
            memberId: "mem_ex_cap",
            memberAge: 28,
            qualityBand: "Q1Probationary",
            draft: { ...BASE_DRAFT, title: `Active fill #${i + 1}` },
            now: NOW + i + 1,
          }),
        );
        expect(fill.ok).toBe(true);
      }
      const restoreCapped = await postMod(cappedItem.item.id, "restore", "Attempt restore above tier cap");
      expect(restoreCapped?.status).toBe(409);
      expect(await restoreCapped?.json()).toEqual({ ok: false, error: "tier_limit_or_category_blocked" });

      // renewExchangeItem enforces tier active-item cap when reviving an expired item and blocks removed_safety.
      const expiredItem = await sql.begin(tx =>
        createExchangeItem(tx as unknown as SQL, {
          memberId: "mem_ex_cap",
          memberAge: 28,
          qualityBand: "Q2Standard",
          draft: { ...BASE_DRAFT, title: "Expired desk lamp" },
          now: NOW + 10,
        }),
      );
      if (!expiredItem.ok) throw new Error("expected expired seed item");
      await sql`update network.exchange_items set status = 'expired' where id = ${expiredItem.item.id}::uuid`;
      const renewBlocked = await sql.begin(tx =>
        renewExchangeItem(tx as unknown as SQL, expiredItem.item.ref, "mem_ex_cap", NOW + 20, "Q1Probationary"),
      );
      expect(renewBlocked).toEqual({ ok: false, reason: "tier_limit_or_category_blocked" });

      const renewRemoved = await sql.begin(tx =>
        renewExchangeItem(tx as unknown as SQL, cappedItem.item.ref, "mem_ex_cap", NOW + 20, "Q2Standard"),
      );
      expect(renewRemoved).toEqual({ ok: false, reason: "removed_safety" });

      // resolveExchangeMemberQualityBand detects hype-pitch facets and quarantine; exchangeMemberSafetyProblem blocks staff holds and minor signals.
      await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status)
        values ('ntwrk', 'mem_ex_cap:pitch', 'mem_ex_cap', 'fact', 'pitch signal', array['hv:hype:pitch']::text[], 'agent_private', 'inferred', 'chat', 0.9, 'confirmed')`;
      const resolvedBand = await sql.begin(tx => resolveExchangeMemberQualityBand(tx as unknown as SQL, "mem_ex_cap"));
      expect(resolvedBand).toBe("Q1Probationary");

      await sql`insert into platform.person_minor_signals (person_id, at) values (${bannedPersonId}::uuid, now()) on conflict do nothing`;
      const safetyBlocked = await sql.begin(tx => exchangeMemberSafetyProblem(tx as unknown as SQL, bannedPersonId));
      expect(safetyBlocked).toBe("minor_signal");
    } finally {
      await sql.close();
      await dropDb(url);
    }
  });
});
