import { describe, expect, test } from "vitest";
import { nextSameSlot } from "../src/packs/friendship/planner.ts";

describe("engine-next-same-slot-invalid-lead", () => {
  test("engine-next-same-slot-invalid-lead", () => {
    const at = Date.UTC(2026, 11, 14, 19, 0); expect(() => nextSameSlot(at, at, { minLeadHours: NaN } as never)).toThrow(); expect(() => nextSameSlot(NaN, at, { minLeadHours: 24 } as never)).toThrow();
    expect(nextSameSlot(at, at, { minLeadHours: 24 } as never)).toBeGreaterThan(at);
  });
});
