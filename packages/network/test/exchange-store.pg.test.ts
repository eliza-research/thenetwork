import { describe, expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import {
  countActiveExchangeItems,
  createExchangeItem,
  exchangeMemberSafetyProblem,
  handleExchangeStaff,
  publishExchangeDraft,
  renewExchangeItem,
  resolveExchangeMemberQualityBand,
  resolveMemberQualityBand,
  updateExchangeItemStatus,
  writeExchangeStaffAudit,
  type ExchangeStaffDeps,
} from "../service/exchange-store.ts";
import { parseExchangeCommand, type ParsedExchangeDraft } from "../src/exchange.ts";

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

  test("expired listings do not count against the tier cap before the expiry sweep runs", async () => {
    const url = await migratedDb("exchange_store_expired_cap");
    const sql = new SQL({ url, max: 4 });
    try {
      await sql`insert into network.members (app_id, id, name, home_city, age) values ('ntwrk', 'mem_ex_expired', 'Expired', 'nyc', 27)`;
      const memberId = "mem_ex_expired";
      const create = (title: string, now: number) => sql.begin(tx => createExchangeItem(tx as unknown as SQL, {
        memberId, memberAge: 27, qualityBand: "Q1Probationary",
        draft: { ...BASE_DRAFT, title, ttlMs: DAY }, now,
      }));
      const first = await create("Short-lived item", NOW);
      if (!first.ok) throw new Error(first.reason);
      expect((await create("Second item", NOW + 1)).ok).toBe(true);
      expect(await countActiveExchangeItems(sql, memberId, NOW + DAY - 1)).toBe(2);
      expect(await countActiveExchangeItems(sql, memberId, NOW + DAY)).toBe(1);
      expect((await create("Replacement item", NOW + DAY)).ok).toBe(true);
      const renewal = await sql.begin(tx =>
        renewExchangeItem(tx as unknown as SQL, first.item.ref, memberId, NOW + DAY, "Q1Probationary"),
      );
      expect(renewal).toEqual({ ok: false, reason: "tier_limit_or_category_blocked" });
      expect(await countActiveExchangeItems(sql, memberId, NOW + DAY + 1)).toBe(1);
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
      expect(await countActiveExchangeItems(sql, "mem_ex_race", NOW)).toBe(2);
    } finally {
      await sql.close();
      await dropDb(url);
    }
  });

  test("a draft is stored at the active tier cap and publish rechecks the cap", async () => {
    const url = await migratedDb("exchange_store_draft_cap");
    const sql = new SQL({ url, max: 4 });
    try {
      await sql`insert into network.members (app_id, id, name, home_city, age) values ('ntwrk', 'mem_ex_draft', 'Draft', 'nyc', 27)`;
      for (let i = 0; i < 2; i++) {
        const created = await sql.begin(tx => createExchangeItem(tx as unknown as SQL, {
          memberId: "mem_ex_draft", memberAge: 27, qualityBand: "Q1Probationary",
          draft: { ...BASE_DRAFT, title: `Active item #${i + 1}` }, now: NOW + i,
        }));
        expect(created.ok).toBe(true);
      }
      const draft = await sql.begin(tx => createExchangeItem(tx as unknown as SQL, {
        memberId: "mem_ex_draft", memberAge: 27, qualityBand: "Q1Probationary",
        draft: { ...BASE_DRAFT, title: "Draft at cap" }, status: "draft", now: NOW + 10,
      }));
      expect(draft.ok).toBe(true);
      if (!draft.ok) throw new Error(draft.reason);
      expect(draft.item.status).toBe("draft");
      const published = await sql.begin(tx => publishExchangeDraft(tx as unknown as SQL, draft.item.ref, "mem_ex_draft", 27, NOW + 20, "Q1Probationary"));
      expect(published).toEqual({ ok: false, reason: "tier_limit_or_category_blocked" });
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

      // Regression (#9): renewing an expired item respects tier active-item caps and blocks removed_safety.
      const expItem = await sql.begin(tx =>
        createExchangeItem(tx as unknown as SQL, {
          memberId: "mem_ex_cap",
          memberAge: 28,
          qualityBand: "Q2Standard",
          draft: { ...BASE_DRAFT, title: "Expired cap test" },
          now: NOW + 10,
        }),
      );
      if (!expItem.ok) throw new Error("expected expired test item");
      await sql`update network.exchange_items set status = 'expired' where app_id = 'ntwrk' and id = ${expItem.item.id}::uuid`;
      const blockedRenew = await sql.begin(tx =>
        renewExchangeItem(tx as unknown as SQL, expItem.item.ref, "mem_ex_cap", NOW + 20, "Q1Probationary"),
      );
      expect(blockedRenew).toEqual({ ok: false, reason: "tier_limit_or_category_blocked" });
      const blockedSafetyRenew = await sql.begin(tx =>
        renewExchangeItem(tx as unknown as SQL, cappedItem.item.ref, "mem_ex_cap", NOW + 20, "Q2Standard"),
      );
      expect(blockedSafetyRenew).toEqual({ ok: false, reason: "removed_safety" });

      // Regression (#9): resolveMemberQualityBand / resolveExchangeMemberQualityBand & exchangeMemberSafetyProblem
      await sql`insert into platform.person_safety_quarantine (person_id, reason, origin_app, active, created_at)
        values (${bannedPersonId}, 'safety_test', 'ntwrk', true, ${NOW})
        on conflict (person_id) do update set active = true, cleared_at = null`;
      const qBandQuarantined = await sql.begin(tx => resolveMemberQualityBand(tx as unknown as SQL, "mem_ex_banned"));
      expect(qBandQuarantined).toBe("Q0Quarantine");

      await sql`insert into network.facets (id, app_id, member_id, kind, value, tags, privacy_scope, provenance)
        values ('fac_hype_ex', 'ntwrk', 'mem_ex_cap', 'trait', 'hv:hype:pitch', array['hv:hype:pitch'], 'agent_private', 'inferred')`;
      const qBandProb = await sql.begin(tx => resolveMemberQualityBand(tx as unknown as SQL, "mem_ex_cap"));
      expect(qBandProb).toBe("Q1Probationary");
      const qBandAlias = await sql.begin(tx => resolveExchangeMemberQualityBand(tx as unknown as SQL, "mem_ex_cap"));
      expect(qBandAlias).toBe("Q1Probationary");

      await sql`insert into platform.person_minor_signals (person_id, at) values (${bannedPersonId}::uuid, now()) on conflict do nothing`;
      const safetyBlocked = await sql.begin(tx => exchangeMemberSafetyProblem(tx as unknown as SQL, bannedPersonId));
      expect(safetyBlocked).toBe("quarantined");
    } finally {
      await sql.close();
      await dropDb(url);
    }
  });

  test("polite exchange lifecycle commands manage real listings and reject questions", async () => {
    const url = await migratedDb("exchange_store_courtesy");
    const sql = new SQL({ url, max: 4 });
    const ctx = { age: 29, source: "thread", defaultCity: "nyc" } as const;
    try {
      await sql`insert into network.members (app_id, id, name, home_city, age) values ('ntwrk', 'mem_ex_polite', 'Mina', 'nyc', 29)`;
      const created = await sql.begin(tx =>
        createExchangeItem(tx as unknown as SQL, {
          memberId: "mem_ex_polite",
          memberAge: 29,
          qualityBand: "Q2Standard",
          draft: BASE_DRAFT,
          now: NOW,
        }),
      );
      if (!created.ok) throw new Error("expected polite exchange item");
      const ref = created.item.ref;

      const listPolite = ["my listings please", "show my listings, thanks", "list my listings please", "please show my listings?"];
      for (const text of listPolite) {
        expect(parseExchangeCommand(text, ctx), text).toEqual({ kind: "command", command: { kind: "list_mine" } });
      }

      const pauseRef = parseExchangeCommand(`please pause ${ref}`, ctx);
      expect(pauseRef).toEqual({ kind: "command", command: { kind: "pause", ref } });
      const paused = await sql.begin(tx => updateExchangeItemStatus(tx as unknown as SQL, ref, "mem_ex_polite", "paused", NOW + 1000, "Q2Standard"));
      expect(paused.ok && paused.item.status).toBe("paused");

      const resumeRef = parseExchangeCommand(`resume ${ref}, thank you`, ctx);
      expect(resumeRef).toEqual({ kind: "command", command: { kind: "resume", ref } });
      const resumed = await sql.begin(tx => updateExchangeItemStatus(tx as unknown as SQL, ref, "mem_ex_polite", "active", NOW + 2000, "Q2Standard"));
      expect(resumed.ok && resumed.item.status).toBe("active");

      const keepRef = parseExchangeCommand(`keep ${ref} please`, ctx);
      expect(keepRef).toEqual({ kind: "command", command: { kind: "keep", ref } });
      const renewed = await sql.begin(tx => renewExchangeItem(tx as unknown as SQL, ref, "mem_ex_polite", NOW + 3000, "Q2Standard"));
      expect(renewed.ok).toBe(true);

      const closeRef = parseExchangeCommand(`close ${ref}, thanks`, ctx);
      expect(closeRef).toEqual({ kind: "command", command: { kind: "close", ref } });
      const closed = await sql.begin(tx => updateExchangeItemStatus(tx as unknown as SQL, ref, "mem_ex_polite", "closed", NOW + 4000, "Q2Standard"));
      expect(closed.ok && closed.item.status).toBe("closed");

      expect(parseExchangeCommand("pause 1 please", ctx)).toEqual({ kind: "command", command: { kind: "pause", index: 1 } });
      expect(parseExchangeCommand("keep my bike listing please", ctx)).toEqual({ kind: "command", command: { kind: "keep", query: "bike" } });
      expect(parseExchangeCommand("pause 1 thanks so much", ctx)).toEqual({ kind: "command", command: { kind: "pause", index: 1 } });
      expect(parseExchangeCommand("thanks, pause 1", ctx)).toEqual({ kind: "command", command: { kind: "pause", index: 1 } });
      expect(parseExchangeCommand("thank you, close 1", ctx)).toEqual({ kind: "command", command: { kind: "close", index: 1 } });
      expect(parseExchangeCommand("thanks so much, resume 2", ctx)).toEqual({ kind: "command", command: { kind: "resume", index: 2 } });

      for (const text of [
        "thanks",
        "please",
        "thank you",
        "she said pause 1 please",
        "pause please",
        "don't pause 1 please",
        "pause 1 please?",
        "please pause 1?",
        "thanks, close 1?",
        `please close ${ref}?`,
        "pause my bike listing please?",
      ]) {
        expect(parseExchangeCommand(text, ctx), text).toEqual({ kind: "none" });
      }
    } finally {
      await sql.close();
      await dropDb(url);
    }
  });

  test("housing price floor applies at the store boundary, not only in text parsing", async () => {
    const url = await migratedDb("exchange_store_housing_floor");
    const sql = new SQL({ url, max: 4 });
    try {
      await sql`insert into network.members (app_id, id, name, home_city, age) values ('ntwrk', 'mem_hf', 'Hal', 'nyc', 30)`;
      const draft: ParsedExchangeDraft = {
        ...BASE_DRAFT, category: "housing", subCategory: "housing_apt", mode: "paid_in_person",
        title: "Sunny one bedroom", summary: "Available now, deposit by wire.", priceCents: 20_000,
      };
      // A below-floor draft (e.g. from MCP profile extras) must not publish active.
      const created = await sql.begin(tx => createExchangeItem(tx as unknown as SQL, {
        memberId: "mem_hf", memberAge: 30, qualityBand: "Q2Standard", draft, status: "draft", now: NOW,
      }));
      expect(created.ok).toBe(true);
      if (!created.ok) throw new Error(created.reason);
      const published = await sql.begin(tx => publishExchangeDraft(tx as unknown as SQL, created.item.ref, "mem_hf", 30, NOW));
      expect(published).toEqual({ ok: false, reason: "price_outlier_scam" });
      // Direct active creation below the floor is refused too.
      const direct = await sql.begin(tx => createExchangeItem(tx as unknown as SQL, {
        memberId: "mem_hf", memberAge: 30, qualityBand: "Q2Standard", draft, status: "active", now: NOW,
      }));
      expect(direct).toEqual({ ok: false, reason: "price_outlier_scam" });
    } finally {
      await sql.close();
      await dropDb(url);
    }
  });

  test("POST /exchange enforces authoritative birth_date, age_floor, signup_eligibility, deleted_at, and membership state", async () => {
    const url = await migratedDb("exchange_store_ops_age_authority");
    const sql = new SQL({ url, max: 4 });
    const adminUser = {
      id: "staff-admin-age",
      roles: ["admin" as const],
      grants: [{ role: "admin" as const, app: "ntwrk" }],
      via: "token" as const,
    };
    const deps: ExchangeStaffDeps = {
      transaction: (_app, run) => sql.begin(tx => run(tx as unknown as SQL)),
      writeAudit: writeExchangeStaffAudit,
      now: () => NOW,
    };
    const postCreate = (memberId: string) =>
      handleExchangeStaff(
        deps,
        new Request("https://ops.ntwrk.party/exchange", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            memberId,
            title: "Official setup task",
            summary: "Help set up chairs for Friday meetup.",
            city: "nyc",
            side: "seeking",
            category: "services",
            mode: "free",
            priceCents: 0,
          }),
        }),
        {
          app: "ntwrk",
          path: "/exchange",
          url: new URL("https://ops.ntwrk.party/exchange"),
          user: adminUser,
        },
      );

    try {
      const birthMinorId = "33333333-3333-4333-8333-333333333331";
      const floorMinorId = "33333333-3333-4333-8333-333333333332";
      const eligMinorId = "33333333-3333-4333-8333-333333333333";
      const erasedPersonId = "33333333-3333-4333-8333-333333333334";
      const removedMemberPersonId = "33333333-3333-4333-8333-333333333335";
      const adultPersonId = "33333333-3333-4333-8333-333333333336";

      await sql`
        insert into platform.people (id, lowest_age, birth_date, birth_lower, birth_upper, birth_youngest, deleted_at, phone_hash)
        values
          (${birthMinorId}::uuid, null, 20100615, 20100615, 20100615, 20100615, null, ${"c".repeat(64)}),
          (${floorMinorId}::uuid, 25, null, null, null, null, null, ${"d".repeat(64)}),
          (${eligMinorId}::uuid, 25, null, null, null, null, null, ${"e".repeat(64)}),
          (${erasedPersonId}::uuid, 28, null, null, null, null, ${new Date(NOW - DAY)}, ${"f".repeat(64)}),
          (${removedMemberPersonId}::uuid, 28, null, null, null, null, null, ${"a".repeat(64)}),
          (${adultPersonId}::uuid, 28, 19980615, 19980615, 19980615, 19980615, null, ${"9".repeat(64)})
      `;
      await sql`
        insert into platform.age_floor (phone_hash, lowest_age, at)
        values (${"d".repeat(64)}, 16, ${new Date(NOW - DAY)})
      `;
      await sql`
        insert into platform.signup_eligibility (person_id, initial_minor_age, eligible_at)
        values (${eligMinorId}::uuid, 16, ${new Date(NOW + 365 * DAY)})
      `;
      await sql`
        insert into platform.memberships (app_id, person_id, member_id, state)
        values
          ('ntwrk', ${removedMemberPersonId}::uuid, 'mem_ops_removed', 'removed'),
          ('ntwrk', ${adultPersonId}::uuid, 'mem_ops_adult', 'active')
      `;
      await sql`
        insert into network.members (app_id, id, name, home_city, age, person_id)
        values
          ('ntwrk', 'mem_ops_birth_minor', 'BirthMinor', 'nyc', 22, ${birthMinorId}::uuid),
          ('ntwrk', 'mem_ops_floor_minor', 'FloorMinor', 'nyc', 25, ${floorMinorId}::uuid),
          ('ntwrk', 'mem_ops_elig_minor', 'EligMinor', 'nyc', 25, ${eligMinorId}::uuid),
          ('ntwrk', 'mem_ops_erased', 'ErasedPerson', 'nyc', 28, ${erasedPersonId}::uuid),
          ('ntwrk', 'mem_ops_removed', 'RemovedMember', 'nyc', 28, ${removedMemberPersonId}::uuid),
          ('ntwrk', 'mem_ops_adult', 'LiveAdult', 'nyc', 28, ${adultPersonId}::uuid)
      `;

      for (const memberId of [
        "mem_ops_birth_minor",
        "mem_ops_floor_minor",
        "mem_ops_elig_minor",
        "mem_ops_erased",
        "mem_ops_removed",
      ]) {
        const res = await postCreate(memberId);
        expect(res?.status, memberId).toBe(409);
        expect(await res?.json(), memberId).toEqual({ ok: false, error: "ops_member_ineligible" });
      }

      const okRes = await postCreate("mem_ops_adult");
      expect(okRes?.status).toBe(201);
      expect(await okRes?.json()).toMatchObject({ ok: true, item: { memberId: "mem_ops_adult", status: "active" } });
    } finally {
      await sql.close();
      await dropDb(url);
    }
  });
});
