import { describe, expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import {
  handleExchangeStaff,
  type ExchangeStaffAudit,
  type ExchangeStaffDeps,
} from "../service/exchange-store.ts";

const NOW = Date.UTC(2026, 10, 15, 16, 0, 0);
const STAFF_ADMIN = {
  id: "staff-admin-1",
  roles: ["admin" as const],
  grants: [{ role: "admin" as const, app: "ntwrk" }],
  via: "token" as const,
};

interface MockOwnerRow {
  account_status: string;
  opted_out: boolean;
  member_age: number | null;
  person_id: string | null;
  person_deleted_at: Date | null;
  person_lowest_age: number | null;
  person_birth_date: number | null;
  person_birth_youngest: number | null;
  floor_lowest_age: number | null;
  floor_birth_youngest: number | null;
  signup_initial_minor_age: number | null;
  signup_eligible_at: Date | null;
  membership_state: string | null;
  banned: boolean;
  safety_held: boolean;
  quarantined: boolean;
  minor_signal: boolean;
}

const BASE_ADULT_OWNER: MockOwnerRow = {
  account_status: "active",
  opted_out: false,
  member_age: 26,
  person_id: "11111111-1111-4111-8111-111111111111",
  person_deleted_at: null,
  person_lowest_age: 26,
  person_birth_date: 20000115,
  person_birth_youngest: 20000115,
  floor_lowest_age: null,
  floor_birth_youngest: null,
  signup_initial_minor_age: null,
  signup_eligible_at: null,
  membership_state: "active",
  banned: false,
  safety_held: false,
  quarantined: false,
  minor_signal: false,
};

function makeHarness(owner: MockOwnerRow | undefined, existingItem?: { id: string; member_id: string }) {
  const audits: ExchangeStaffAudit[] = [];
  let ownerQuerySql = "";
  let inserted = false;

  const txFn = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const query = strings.join("?").replace(/\s+/g, " ").trim().toLowerCase();
    if (query.startsWith("select pg_advisory_xact_lock")) return [];
    if (query.includes("from network.members m")) {
      ownerQuerySql = query;
      return owner ? [owner] : [];
    }
    if (query.startsWith("select * from network.exchange_items") && query.includes("for update")) {
      if (!existingItem) return [];
      return [{
        id: existingItem.id,
        ref: "EX-TEST01",
        app_id: "ntwrk",
        member_id: existingItem.member_id,
        side: "offering",
        category: "services",
        sub_category: "services_general",
        mode: "free",
        title: "Volunteer setup help",
        summary: "Community venue setup help.",
        city: "nyc",
        neighborhood: null,
        price_cents: 0,
        tags: ["official_network_task"],
        shared_roommate_gender_pref: null,
        status: "removed_safety",
        renewal_count: 0,
        expires_at: new Date(NOW + 7 * DAY),
        created_at: new Date(NOW - DAY),
        updated_at: new Date(NOW - DAY),
      }];
    }
    if (query.includes("select count(*)::int as cnt from network.exchange_items")) {
      return [{ cnt: 0 }];
    }
    if (query.startsWith("insert into network.exchange_items")) {
      inserted = true;
      const [id, ref, memberId, side, category, subCategory, mode, title, summary, city, neighborhood, priceCents, tags, sharedRoommateGenderPref, status, expiresAt, nowDate] = values;
      return [{
        id,
        ref,
        app_id: "ntwrk",
        member_id: memberId,
        side,
        category,
        sub_category: subCategory,
        mode,
        title,
        summary,
        city,
        neighborhood,
        price_cents: priceCents,
        tags: Array.isArray(tags) ? tags : [],
        shared_roommate_gender_pref: sharedRoommateGenderPref,
        status,
        renewal_count: 0,
        expires_at: expiresAt,
        created_at: nowDate,
        updated_at: nowDate,
      }];
    }
    if (query.startsWith("update network.exchange_items")) {
      return [{
        id: existingItem?.id,
        ref: "EX-TEST01",
        app_id: "ntwrk",
        member_id: existingItem?.member_id,
        side: "offering",
        category: "services",
        sub_category: "services_general",
        mode: "free",
        title: "Volunteer setup help",
        summary: "Community venue setup help.",
        city: "nyc",
        neighborhood: null,
        price_cents: 0,
        tags: ["official_network_task"],
        shared_roommate_gender_pref: null,
        status: "active",
        renewal_count: 0,
        expires_at: new Date(NOW + 7 * DAY),
        created_at: new Date(NOW - DAY),
        updated_at: new Date(NOW),
      }];
    }
    return [];
  }) as unknown as SQL;

  (txFn as unknown as { array: (items: unknown[]) => unknown[] }).array = (items: unknown[]) => items;

  const deps: ExchangeStaffDeps = {
    transaction: async (_app, run) => run(txFn),
    writeAudit: async (_tx, entry) => { audits.push(entry); },
    now: () => NOW,
  };

  return {
    deps,
    audits,
    get ownerQuerySql() { return ownerQuerySql; },
    get inserted() { return inserted; },
  };
}

function postOpsCreate(deps: ExchangeStaffDeps, memberId = "mem_ops_1") {
  return handleExchangeStaff(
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
      user: STAFF_ADMIN,
    },
  );
}

describe("POST /exchange authoritative owner age and standing checks", () => {
  test("rejects verified-browser minor whose minor age comes only from platform.people.birth_date (null lowest_age, stale adult member_age)", async () => {
    const h = makeHarness({
      ...BASE_ADULT_OWNER,
      member_age: 22,
      person_lowest_age: null,
      person_birth_date: 20100615, // 16 on 2026-11-15
      person_birth_youngest: 20100615,
    });
    const res = await postOpsCreate(h.deps);
    expect(res?.status).toBe(409);
    expect(await res?.json()).toEqual({ ok: false, error: "ops_member_ineligible" });
    expect(h.inserted).toBe(false);
    expect(h.ownerQuerySql).toContain("platform.age_floor");
    expect(h.ownerQuerySql).toContain("platform.signup_eligibility");
    expect(h.ownerQuerySql).toContain("platform.memberships");
    expect(h.ownerQuerySql).toContain("p.birth_date");
    expect(h.ownerQuerySql).toContain("p.deleted_at");
    expect(h.audits.some(a => a.action === "create_ops_exchange_item" && a.ok === false)).toBe(true);
  });

  test.each([
    [
      "age_floor.lowest_age minor",
      { ...BASE_ADULT_OWNER, floor_lowest_age: 16 },
    ],
    [
      "age_floor.birth_youngest minor",
      { ...BASE_ADULT_OWNER, floor_birth_youngest: 20100615 },
    ],
    [
      "signup_eligibility unexpired minor window",
      {
        ...BASE_ADULT_OWNER,
        signup_initial_minor_age: 16,
        signup_eligible_at: new Date(NOW + 365 * DAY),
      },
    ],
    [
      "erased person (platform.people.deleted_at set)",
      { ...BASE_ADULT_OWNER, person_deleted_at: new Date(NOW - DAY) },
    ],
    [
      "removed membership (platform.memberships.state = removed)",
      { ...BASE_ADULT_OWNER, membership_state: "removed" },
    ],
    [
      "restricted membership (platform.memberships.state = restricted)",
      { ...BASE_ADULT_OWNER, membership_state: "restricted" },
    ],
  ])("rejects %s with 409 ops_member_ineligible", async (_label, owner) => {
    const h = makeHarness(owner);
    const res = await postOpsCreate(h.deps);
    expect(res?.status).toBe(409);
    expect(await res?.json()).toEqual({ ok: false, error: "ops_member_ineligible" });
    expect(h.inserted).toBe(false);
  });

  test("allows an active live adult owner and creates the ops exchange item", async () => {
    const h = makeHarness(BASE_ADULT_OWNER);
    const res = await postOpsCreate(h.deps);
    expect(res?.status).toBe(201);
    const body = await res?.json() as { ok: boolean; item?: { memberId: string; status: string } };
    expect(body.ok).toBe(true);
    expect(body.item?.memberId).toBe("mem_ops_1");
    expect(body.item?.status).toBe("active");
    expect(h.inserted).toBe(true);
  });

  test("POST /exchange/:id/restore keeps owner_ineligible vs owner_not_adult split via shared helper", async () => {
    const itemId = "22222222-2222-4222-8222-222222222222";
    const postRestore = (deps: ExchangeStaffDeps) =>
      handleExchangeStaff(
        deps,
        new Request(`https://ops.ntwrk.party/exchange/${itemId}/restore`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reason: "Checking shared standing helper" }),
        }),
        {
          app: "ntwrk",
          path: `/exchange/${itemId}/restore`,
          url: new URL(`https://ops.ntwrk.party/exchange/${itemId}/restore`),
          user: STAFF_ADMIN,
        },
      );

    const hMinor = makeHarness(
      { ...BASE_ADULT_OWNER, member_age: 22, person_lowest_age: null, person_birth_date: 20100615, person_birth_youngest: 20100615 },
      { id: itemId, member_id: "mem_minor_restore" },
    );
    const resMinor = await postRestore(hMinor.deps);
    expect(resMinor?.status).toBe(409);
    expect(await resMinor?.json()).toEqual({ ok: false, error: "owner_not_adult" });

    const hErased = makeHarness(
      { ...BASE_ADULT_OWNER, person_deleted_at: new Date(NOW - DAY) },
      { id: itemId, member_id: "mem_erased_restore" },
    );
    const resErased = await postRestore(hErased.deps);
    expect(resErased?.status).toBe(409);
    expect(await resErased?.json()).toEqual({ ok: false, error: "owner_ineligible" });
  });
});
