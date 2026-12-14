import { describe, expect, test } from "vitest";
import { organizingReach } from "../src/levers.ts";

describe("cap-organizing-duplicate-plan", () => {
  test("cap-organizing-duplicate-plan", () => {
    const org = (id: string, planId: string) => ({ id, member: "a", t: 1000, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: ["b", "c"], confirmedBy: [], outcome: "organized", planId } }) as never;
    const many = Array.from({ length: 6 }, (_, i) => org(`e${i}`, "p1"));
    expect(organizingReach(many, 2000).max).toBe(organizingReach([org("e0", "p1")], 2000).max);
  });
});
