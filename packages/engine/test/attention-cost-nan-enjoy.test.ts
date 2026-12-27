import { describe, expect, test } from "vitest";
import { attentionCost, composeMessage, type MemberAttention } from "../src/attention.ts";
import type { AttentionItem, CadencePrefs } from "../src/types.ts";

describe("attentionCost with unusable enjoyment", () => {
  test("a NaN enjoyment reads as no enjoyment, not a NaN cost", () => {
    expect(attentionCost([{ effort: "meet_short", enjoy: NaN }])).toBeCloseTo(1.4);
  });
  test("infinite enjoyment still clamps to the ends of the range", () => {
    expect(attentionCost([{ effort: "meet_short", enjoy: Infinity }])).toBe(1);
    expect(attentionCost([{ effort: "meet_short", enjoy: -Infinity }])).toBeCloseTo(1.4);
  });
  test("ordinary enjoyment is unchanged", () => {
    expect(attentionCost([{ effort: "meet_short", enjoy: 0.5 }])).toBeCloseTo(1.2);
    expect(attentionCost([])).toBe(1);
  });
});

describe("composeMessage with a NaN-enjoyment item", () => {
  test("the valid item packed with it still sends", () => {
    const NOW = Date.UTC(2026, 0, 5, 12, 0);
    const prefs: CadencePrefs = {
      mode: "digest", digestDays: [1, 3], digestHour: 12, digestPeriod: "week",
      categoryWeight: {}, maxItemsPerDigest: 3, romanceInDigest: false,
    };
    const member: MemberAttention = {
      memberId: "m1" as MemberAttention["memberId"], state: "normal", age: 30,
      tz: "UTC", quietHours: [22, 7], onlyWhenAsked: false, prefs,
    };
    const solo = (): AttentionItem => ({
      id: "item-1", memberId: member.memberId, kind: "event_suggestion", category: "social",
      others: [], involvesMember: false, effort: "glance", enjoy: 0.9, accept: 1,
      urgency: { expiresAt: NOW + 7 * 86_400_000 }, createdAt: NOW, reviewState: "not_needed", key: "k1",
    });
    const bad = { ...solo(), id: "item-2", key: "k2", enjoy: NaN };
    const res = composeMessage({
      member, items: [solo(), bad], ledger: [], conversation: { outboundSinceInbound: 0 },
      now: NOW, mode: "digest",
    });
    expect(res.send).toBe(true);
    expect(res.items.map(i => i.id)).toContain("item-1");
    expect(Number.isFinite(res.utility)).toBe(true);
    expect(Number.isFinite(res.cost)).toBe(true);
  });
});
