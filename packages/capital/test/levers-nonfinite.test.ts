import { describe, expect, test } from "vitest";
import { effortTier, organizingReach, vouchCapacity } from "../src/levers.ts";
import type { LedgerEntry } from "../src/types.ts";
const entry = (id: string, category: string): LedgerEntry =>
  ({ id, member: "m1", t: 0, category, sign: 1, amount: 1, base: 1, multiplier: 1,
     provenance: { eventId: id, eventType: "test" } } as unknown as LedgerEntry);
describe("levers non-finite guards", () => {
  test("NaN balance/time fall back and padded categories count", () => {
    expect(effortTier(Number.NaN)).toBe(0);
    expect(vouchCapacity([entry("e1", " vouch ")], Number.NaN)).toBe(2);
    expect(vouchCapacity([entry("e1", " vouch ")], 0)).toBeGreaterThan(vouchCapacity([], 0));
    expect(organizingReach([entry("e2", " organizing "), entry("e3", "organizing"), entry("e4", "organizing")], 0).max).toBeGreaterThan(organizingReach([], 0).max);
  });
});
