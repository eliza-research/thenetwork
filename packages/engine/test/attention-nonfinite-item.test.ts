import { describe, expect, test } from "vitest";
import { addToHold, composeMessage, itemGate, revalidateHold, type MemberAttention } from "../src/attention.ts";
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
const solo = (patch: Partial<AttentionItem> = {}): AttentionItem => ({
  id: "item-1", memberId: member.memberId, kind: "event_suggestion", category: "social",
  others: [], involvesMember: false, effort: "glance", enjoy: 0.9, accept: 1,
  urgency: { expiresAt: NOW + 7 * 86_400_000 }, createdAt: NOW, reviewState: "not_needed", key: "k1",
  ...patch,
});

describe("non-finite AttentionItem fields", () => {
  test("itemGate rejects NaN enjoy, accept, and expiry", () => {
    expect(itemGate(member, solo({ enjoy: Number.NaN }), NOW)).toBe("invalid_item");
    expect(itemGate(member, solo({ accept: Number.NaN }), NOW)).toBe("invalid_item");
    expect(itemGate(member, solo({ urgency: { expiresAt: Number.NaN } }), NOW)).toBe("invalid_item");
    expect(itemGate(member, solo(), NOW)).toBeNull();
  });

  test("one NaN item no longer blocks the whole digest", () => {
    const good = solo({ id: "good", key: "good" });
    const bad = solo({ id: "bad", key: "bad", enjoy: Number.NaN });
    const res = composeMessage({
      member, items: [bad, good], ledger: [], conversation: { outboundSinceInbound: 0 },
      now: NOW, mode: "digest",
    });
    expect(res.send).toBe(true);
    expect(res.items.map(i => i.id)).toEqual(["good"]);
  });

  test("addToHold and revalidateHold treat a NaN expiry as expired", () => {
    const bad = solo({ urgency: { expiresAt: Number.NaN } });
    const held = addToHold([], bad, prefs, NOW);
    expect(held.added).toBe(false);
    expect(held.reason).toBe("expired");
    const good = addToHold([], solo(), prefs, NOW);
    expect(good.added).toBe(true);
    const corrupt = { ...good.queue[0]!, urgency: { expiresAt: Number.NaN } };
    const re = revalidateHold([corrupt], NOW);
    expect(re.kept).toEqual([]);
    expect(re.dropped[0]?.reason).toBe("expired");
  });
});
