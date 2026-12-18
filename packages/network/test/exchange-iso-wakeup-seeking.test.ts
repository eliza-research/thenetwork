import { describe, expect, test } from "vitest";
import type { ExchangeItem } from "@thenetwork/core";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import { findIsoWakeupCandidates } from "../service/exchange-store.ts";

const now = Date.UTC(2026, 11, 17, 10, 0, 0);

function item(overrides: Partial<ExchangeItem>): ExchangeItem {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    ref: "EX-TEST1",
    appId: "ntwrk",
    memberId: "mem_seeker",
    side: "seeking",
    category: "items",
    subCategory: "items_general",
    mode: "iso",
    title: "ISO ladder",
    summary: "Looking for a ladder this weekend",
    city: "nyc",
    priceCents: 1_000,
    tags: ["ladder"],
    sharedRoommateGenderPref: null,
    status: "active",
    renewalCount: 0,
    expiresAt: now + 86_400_000,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function rowOf(it: ExchangeItem) {
  return {
    id: it.id,
    ref: it.ref,
    app_id: it.appId,
    member_id: it.memberId,
    side: it.side,
    category: it.category,
    sub_category: it.subCategory,
    mode: it.mode,
    title: it.title,
    summary: it.summary,
    city: it.city,
    neighborhood: null,
    price_cents: it.priceCents,
    tags: [...it.tags],
    shared_roommate_gender_pref: null,
    status: it.status,
    renewal_count: it.renewalCount,
    expires_at: new Date(it.expiresAt),
    created_at: new Date(it.createdAt),
    updated_at: new Date(it.updatedAt),
  };
}

// The store query already filters to the same city/category, active, unexpired,
// other members; this fake only hands back the rows that query would return.
function fakeTx(rows: ReturnType<typeof rowOf>[]): SQL {
  return (async () => rows) as unknown as SQL;
}

describe("exchange ISO wakeup direction", () => {
  test("a newly posted seeking ISO does not wake offering listings as if they were seekers", async () => {
    const seeking = item({});
    const offering = item({
      id: "00000000-0000-4000-8000-000000000002",
      ref: "EX-TEST2",
      memberId: "mem_seller",
      side: "offering",
      mode: "paid_in_person",
      title: "Ladder for sale",
      // Above the seeker's stated budget: the reverse direction also skipped
      // the budget check that only runs for seeking candidates.
      priceCents: 5_000,
    });

    const wakeups = await findIsoWakeupCandidates(fakeTx([rowOf(offering)]), seeking, now);

    expect(wakeups).toEqual([]);
  });

  test("a newly published offering still wakes a compatible seeking ISO within budget", async () => {
    const offering = item({
      id: "00000000-0000-4000-8000-000000000002",
      ref: "EX-TEST2",
      memberId: "mem_seller",
      side: "offering",
      mode: "paid_in_person",
      title: "Ladder for sale",
      priceCents: 500,
    });
    const seeking = item({});

    const wakeups = await findIsoWakeupCandidates(fakeTx([rowOf(seeking)]), offering, now);

    expect(wakeups).toHaveLength(1);
    expect(wakeups[0]?.seekerItem.memberId).toBe("mem_seeker");
    expect(wakeups[0]?.offerItem.memberId).toBe("mem_seller");
  });
});
