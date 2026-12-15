import { describe, expect, test } from "vitest";
import { vouchCapacity } from "../src/levers.ts";

describe("cap-levers-vouch-sign-negative", () => {
  test("cap-levers-vouch-sign-negative", () => {
    const entry = (sign: number) => ({ id: `e${sign}`, member: "a", t: 1000, category: "vouch", sign, amount: 10, base: 10, multiplier: 1, provenance: { eventId: "e", eventType: "member_activated", counterparts: ["b"], confirmedBy: [], outcome: "vouch" } }) as never;
    expect(vouchCapacity([entry(-1)], 2000)).toBe(vouchCapacity([], 2000));
    expect(vouchCapacity([entry(1)], 2000)).toBeGreaterThan(vouchCapacity([], 2000));
  });
});
