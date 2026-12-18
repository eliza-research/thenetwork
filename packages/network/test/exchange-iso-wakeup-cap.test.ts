import { describe, expect, test } from "vitest";
import type { ExchangeItem } from "@thenetwork/core";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import { findIsoWakeupCandidates } from "../service/exchange-store.ts";

const NOW = Date.UTC(2026, 11, 17, 8, 0, 0);

const offer: ExchangeItem = {
  id: "offer-1",
  ref: "EX-offer1",
  appId: "ntwrk",
  memberId: "mem_seller",
  side: "offering",
  category: "services",
  subCategory: "services_general",
  mode: "paid_in_person",
  title: "Photography",
  summary: "sessions",
  city: "nyc",
  priceCents: 12000,
  tags: ["photography"],
  sharedRoommateGenderPref: null,
  status: "active",
  renewalCount: 0,
  expiresAt: NOW + 86_400_000,
  createdAt: NOW,
  updatedAt: NOW,
};

function seekerRow(id: string, memberId: string) {
  return {
    id,
    ref: `EX-${id}`,
    app_id: "ntwrk",
    member_id: memberId,
    side: "seeking",
    category: "services",
    sub_category: "services_general",
    mode: "iso",
    title: "ISO photographer",
    summary: "need headshots",
    city: "nyc",
    neighborhood: null,
    price_cents: null,
    tags: ["photography"],
    shared_roommate_gender_pref: null,
    status: "active",
    renewal_count: 0,
    expires_at: new Date(NOW + 86_400_000),
    created_at: new Date(NOW - 3_600_000),
    updated_at: new Date(NOW - 3_600_000),
  };
}

function fakeTx(seekers: ReturnType<typeof seekerRow>[], queuedToday: Record<string, number>): SQL {
  const tx = (strings: TemplateStringsArray) => {
    const sql = strings.join("?");
    if (sql.includes("from network.events")) {
      return Promise.resolve(Object.entries(queuedToday).map(([member_id, n]) => ({ member_id, n })));
    }
    return Promise.resolve(seekers);
  };
  tx.array = (values: unknown) => values;
  return tx as unknown as SQL;
}

describe("exchange ISO wakeup daily cap", () => {
  test("a seeker already at the daily cap is not due again", async () => {
    const wakeups = await findIsoWakeupCandidates(
      fakeTx([seekerRow("s1", "mem_buyer")], { mem_buyer: 3 }),
      offer,
      NOW,
    );
    expect(wakeups.map(w => w.recheckDue)).toEqual([false]);
  });

  test("one offer queues at most the daily cap for a member with many ISOs", async () => {
    const wakeups = await findIsoWakeupCandidates(
      fakeTx([1, 2, 3, 4, 5].map(i => seekerRow(`s${i}`, "mem_buyer")), {}),
      offer,
      NOW,
    );
    expect(wakeups.filter(w => w.recheckDue)).toHaveLength(3);
  });

  test("a seeker under the daily cap is still due", async () => {
    const wakeups = await findIsoWakeupCandidates(
      fakeTx([seekerRow("s1", "mem_buyer")], { mem_buyer: 2 }),
      offer,
      NOW,
    );
    expect(wakeups.map(w => w.recheckDue)).toEqual([true]);
  });
});
