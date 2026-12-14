import { describe, expect, test } from "vitest";
import { organizingReach } from "../src/levers.ts";

describe("cap-levers-organizing-zero-amount", () => {
  test("cap-levers-organizing-zero-amount", () => {
    const mk = (id: string, amount: number) => ({ id, member: "m", t: 1, category: "organizing", sign: 1, amount, base: 4, multiplier: 0, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", planId: id } }) as never; expect(organizingReach([mk("a", 0), mk("b", 0), mk("c", 0)], 1000).max).toBe(8);
    expect(organizingReach([mk("a", 4), mk("b", 4), mk("c", 4)], 1000).max).toBeGreaterThan(8);
  });
});
