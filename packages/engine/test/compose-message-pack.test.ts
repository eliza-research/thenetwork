import { DEFAULT_ATTENTION } from "../src/config.ts";
import { describe, expect, test } from "vitest";
import { composeMessage, type MemberAttention } from "../src/attention.ts";
import type { AttentionItem, AttentionLedgerEntry } from "../src/types.ts";

const NOW = Date.UTC(2026, 0, 8, 17, 0);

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

const ledger: AttentionLedgerEntry[] = [{
  messageId: "x1", memberId: "m", at: NOW - 3600e3, kind: "digest", itemIds: [],
  countsAgainstCap: true, repliedAt: NOW - 1800e3, replyKind: "less",
}];

const compose = (items: AttentionItem[]) =>
  composeMessage({ member, items, ledger, conversation: { outboundSinceInbound: 0 }, now: NOW, mode: "digest" });

describe("composeMessage pack choice", () => {
  test("sends the cheaper same-person item instead of nothing", () => {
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

test("a zero member-item quota applies to every seed", () => {
  const result = composeMessage({
    member, ledger, conversation: { outboundSinceInbound: 0 }, now: NOW, mode: "digest",
    cfg: { ...DEFAULT_ATTENTION, maxMemberItems: 0 },
    items: [item("blocked", { effort: "glance" })],
  });
  expect(result.send).toBe(false);
  expect(result.items).toEqual([]);
});

test("a message below the quality bar cannot displace a valid message", () => {
  const result = composeMessage({
    member, ledger: [], conversation: { outboundSinceInbound: 0 }, now: NOW, mode: "digest",
    cfg: { ...DEFAULT_ATTENTION, qualityBar: { ...DEFAULT_ATTENTION.qualityBar, normal: 0.85 } },
    items: [item("weak", { enjoy: 0.82, effort: "glance" }), item("strong", { enjoy: 0.95, accept: 0.7 })],
  });
  expect(result.send).toBe(true);
  expect(result.items.map(it => it.id)).toEqual(["strong"]);
});
