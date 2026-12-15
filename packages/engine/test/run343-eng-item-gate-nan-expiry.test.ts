import { describe, expect, test } from "vitest";
import { itemGate } from "../src/attention.ts";

describe("eng-item-gate-nan-expiry", () => {
  test("eng-item-gate-nan-expiry", () => {
    const member = { memberId: "a", age: 30, state: "normal", prefs: { mode: "digest", categoryWeight: {} } } as never;
    const item = (expiresAt: number) => ({ memberId: "a", urgency: { expiresAt }, reviewState: "approved", involvesMember: false, category: "social", effort: "low", enjoy: 1 }) as never;
    expect(itemGate(member, item(Number.NaN), 1000)).toBe("expired");
    expect(itemGate(member, item(500), 1000)).toBe("expired");
    expect(itemGate(member, item(2000), 1000)).toBeNull();
  });
});
