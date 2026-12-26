import { describe, expect, test } from "vitest";
import { composeMessage, type MemberAttention } from "../src/attention.ts";
import type { AttentionItem, CadencePrefs } from "../src/types.ts";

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

describe("composeMessage duplicate items", () => {
  test("the same solo item supplied twice is packed once", () => {
    const res = composeMessage({
      member, items: [solo(), solo()], ledger: [], conversation: { outboundSinceInbound: 0 },
      now: NOW, mode: "digest",
    });
    expect(res.send).toBe(true);
    expect(res.items.map(i => i.id)).toEqual(["item-1"]);
    expect(res.skipped).toContainEqual({ itemId: "item-1", reason: "duplicate_item" });
  });
});
