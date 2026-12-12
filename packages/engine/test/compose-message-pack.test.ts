// composeMessage pack choice: a costly best-V item must not block a cheaper
// same-person item that would clear the send bar on its own.
import { describe, expect, test } from "vitest";
import { composeMessage, type MemberAttention } from "../src/attention.ts";
import type { AttentionItem, AttentionLedgerEntry } from "../src/types.ts";

const NOW = Date.UTC(2026, 0, 8, 17, 0); // Thu 12:00 in America/New_York

const member: MemberAttention = {
  memberId: "m", age: 30, state: "normal", tz: "America/New_York", quietHours: [22, 7], onlyWhenAsked: false,
  prefs: {
    mode: "digest", digestDays: [0, 1, 2, 3, 4, 5, 6], digestHour: 12, digestPeriod: "week",
    categoryWeight: {}, maxItemsPerDigest: 3, romanceInDigest: false,
  },
};

const item = (id: string, over: Partial<AttentionItem> = {}): AttentionItem => ({
  id, memberId: "m", kind: "intro_probe", category: "social", others: ["x"], involvesMember: true,
  effort: "contribute", enjoy: 0.9, accept: 1, urgency: { expiresAt: NOW + 86400e3 },
  createdAt: NOW, reviewState: "approved", key: id, ...over,
});

// One replied "less" interruption raises the shadow price to ~0.844.
const ledger: AttentionLedgerEntry[] = [{
  messageId: "x1", memberId: "m", at: NOW - 3600e3, kind: "digest", itemIds: [],
  countsAgainstCap: true, repliedAt: NOW - 1800e3, replyKind: "less",
}];

const compose = (items: AttentionItem[]) =>
  composeMessage({ member, items, ledger, conversation: { outboundSinceInbound: 0 }, now: NOW, mode: "digest" });

describe("composeMessage pack choice", () => {
  test("sends the cheaper same-person item instead of nothing", () => {
    // A: V 0.90, cost 1.08, utility -0.011. B: V 0.89, cost 1.011, utility +0.037.
    // Both are about "x", so only one can go in the message.
    const a = item("a");
    const b = item("b", { enjoy: 0.89, effort: "glance" });
    expect(compose([a]).send).toBe(false);
    const both = compose([a, b]);
    expect(both.send).toBe(true);
    expect(both.items.map(it => it.id)).toEqual(["b"]);
    expect(both.utility).toBeGreaterThan(0);
    expect(both.skipped).toContainEqual({ itemId: "a", reason: "not_packed" });
  });

  test("still packs in V order when the greedy pack is best", () => {
    const a = item("a", { effort: "glance" });
    const b = item("b", { enjoy: 0.89, effort: "glance", others: ["y"] });
    const r = compose([b, a]);
    expect(r.send).toBe(true);
    expect(r.items.map(it => it.id)).toEqual(["a", "b"]);
  });
});
