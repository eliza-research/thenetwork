import { describe, expect, test } from "vitest";
import { organizingReach, vouchCapacity } from "../src/levers.ts";
const entry = (id: string, category: string, reverses?: string) => ({
  id, member: "m1", t: 0, category, sign: 1, amount: 1, base: 1, multiplier: 1,
  provenance: { eventId: id, eventType: "x", counterparts: [], confirmedBy: [], outcome: "x", ...(reverses ? { reverses } : {}) },
}) as never;
describe("capital lever reversal trimming", () => {
  test("a padded reversal id removes its credit from both levers", () => {
    const at = 1000;
    expect(vouchCapacity([entry("e1", "vouch")], at)).toBe(3);
    expect(vouchCapacity([entry("e1", "vouch"), entry("r1", "reversal", " e1 ")], at)).toBe(2);
    const sessions = [entry("o1", "organizing"), entry("o2", "organizing"), entry("o3", "organizing")];
    expect(organizingReach(sessions, at).max).toBe(10);
    expect(organizingReach([...sessions, entry("r2", "reversal", " o3 ")], at).max).toBe(8);
  });
});
