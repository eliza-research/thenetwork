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
  categoriesOptIn: ["romance", "social"],
};
// Normal state: quality bar 0.3, lambda 0.25. The romance item's enjoy (0.29) is below the
// bar, but its utility (0.29 - 0.25 * 1.071 = 0.02225) beats the social digest's
// (~0.2673 - 0.25 * 1.01 = ~0.0148), whose enjoy (0.9) clears the bar.
const romance: AttentionItem = {
  id: "romance-1", memberId: member.memberId, kind: "intro_probe", category: "romance",
  others: ["m2" as AttentionItem["others"][number]], involvesMember: true, effort: "glance",
  enjoy: 0.29, accept: 1, urgency: { expiresAt: NOW + 7 * 86_400_000 }, createdAt: NOW,
  reviewState: "approved", key: "k-romance",
};
const social: AttentionItem = {
  id: "social-1", memberId: member.memberId, kind: "event_suggestion", category: "social",
  others: [], involvesMember: false, effort: "glance", enjoy: 0.9, accept: 0.18,
  urgency: { expiresAt: NOW + 7 * 86_400_000 }, createdAt: NOW, reviewState: "not_needed", key: "k-social",
};

describe("composeMessage quality bar across candidate messages", () => {
  test("a below-bar romance-only message does not veto a digest that clears the bar", () => {
    const res = composeMessage({
      member, items: [romance, social], ledger: [], conversation: { outboundSinceInbound: 0 },
      now: NOW, mode: "digest",
    });
    expect(res.send).toBe(true);
    expect(res.reason).toBe("ok");
    expect(res.items.map(i => i.id)).toEqual(["social-1"]);
  });

  test("still below_quality_bar when no candidate message clears the bar", () => {
    const res = composeMessage({
      member, items: [romance], ledger: [], conversation: { outboundSinceInbound: 0 },
      now: NOW, mode: "digest",
    });
    expect(res.send).toBe(false);
    expect(res.reason).toBe("below_quality_bar");
    expect(res.items).toEqual([]);
  });
});
