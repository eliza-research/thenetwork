import { describe, expect, test } from "vitest";
import { vouchCapacity } from "../src/levers.ts";

describe("cap-levers-zero-amount-penalty-lock", () => {
  test("cap-levers-zero-amount-penalty-lock", () => {
    const zero = { id: "a1", member: "m", t: 900, category: "abuse", sign: -1, amount: 0, base: 20, multiplier: 1, provenance: { eventId: "a1", eventType: "abuse_confirmed", counterparts: [], confirmedBy: [], outcome: "x" } }; expect(vouchCapacity([zero as never], 1000)).toBeGreaterThan(0);
    const real = { ...zero, amount: -20 }; expect(vouchCapacity([real as never], 1000)).toBe(0);
  });
});
