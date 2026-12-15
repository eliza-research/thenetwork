import { describe, expect, test } from "vitest";
import { vouchCapacity } from "../src/levers.ts";

describe("cap-levers-vouch-sign-negative", () => {
  test("cap-levers-vouch-sign-negative", () => {
    const entry = (sign: number) => ({ id: `e${sign}`, member: "a", t: 1000, category: "vouch", sign, amount: 10, base: 10, multiplier: 1, provenance: { eventId: "e", eventType: "member_activated", counterparts: ["b"], confirmedBy: [], outcome: "vouch" } }) as never;
    expect(vouchCapacity([entry(-1)], 2000)).toBe(vouchCapacity([], 2000));
    expect(vouchCapacity([entry(1)], 2000)).toBeGreaterThan(vouchCapacity([], 2000));
  });
  test("run349 follow-up", () => {
    const stake = (sign: number, amount: number) => ({ id: `s${sign}`, member: "a", t: 1000, category: "vouch_stake", sign, amount, base: 10, multiplier: 1, provenance: { eventId: "e", eventType: "member_removed", counterparts: ["b"], confirmedBy: [], outcome: "stake" } }) as never;
    expect(vouchCapacity([stake(1, 10)], 2000)).toBe(vouchCapacity([], 2000));
    expect(vouchCapacity([stake(-1, -10)], 2000)).toBeLessThanOrEqual(vouchCapacity([], 2000));
    const badAmount = { id: "e9", member: "a", t: 1000, category: "vouch", sign: 1, amount: -10, base: 10, multiplier: 1, provenance: { eventId: "e", eventType: "member_activated", counterparts: ["b"], confirmedBy: [], outcome: "vouch" } } as never;
    expect(vouchCapacity([badAmount], 2000)).toBe(vouchCapacity([], 2000));
  });
});
