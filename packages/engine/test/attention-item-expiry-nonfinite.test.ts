import { describe, expect, test } from "vitest";
import { addToHold, defaultCadence, itemGate, revalidateHold, type MemberAttention } from "../src/attention.ts";

const NOW = Date.UTC(2026, 11, 14, 12);
const member = {
  memberId: "m1", state: "normal", age: 30, tz: "UTC", quietHours: [22, 8],
  onlyWhenAsked: false, prefs: defaultCadence("normal"),
} as MemberAttention;
const item = (expiresAt: number) => ({
  id: "i1", memberId: "m1", kind: "intro_probe", category: "friends", others: [],
  involvesMember: false, effort: "meet_short", enjoy: 0.9, accept: 0.5,
  urgency: { expiresAt }, createdAt: NOW, reviewState: "not_needed", key: "k1", stage: "first",
}) as never;

describe("attention item expiry gates fail closed on a non-finite expiry", () => {
  test("itemGate refuses NaN and Infinity expiries instead of never expiring", () => {
    expect(itemGate(member, item(Number.NaN), NOW)).toBe("expired");
    expect(itemGate(member, item(Number.POSITIVE_INFINITY), NOW)).toBe("expired");
    expect(itemGate(member, item(NOW - 1), NOW)).toBe("expired");
    expect(itemGate(member, item(NOW + 60_000), NOW)).toBeNull();
  });

  test("addToHold and revalidateHold drop a NaN-expiry item as expired", () => {
    const added = addToHold([], item(Number.NaN), member.prefs, NOW);
    expect(added.added).toBe(false);
    expect(added.reason).toBe("expired");
    const held = { ...(item(Number.NaN) as object), heldReason: "digest_wait", heldAt: NOW, revalidateAt: NOW } as never;
    const { kept, dropped } = revalidateHold([held], NOW);
    expect(kept).toHaveLength(0);
    expect(dropped.map(d => d.reason)).toEqual(["expired"]);
  });
});
