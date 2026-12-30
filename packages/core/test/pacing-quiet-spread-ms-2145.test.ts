import { describe, expect, test } from "vitest";
import { quietHoursSpreadOffsetMs } from "../src/pacing/index.ts";

describe("quiet-hours spread offset", () => {
  test("a window just over a second spreads over its milliseconds, not two whole seconds", () => {
    // fnv1a("member-a") is 1590774417: 1590774417 % 1501 is 1108, where the
    // whole-second reading gave (1590774417 % 2) * 1000, i.e. only 0 or 1000.
    expect(quietHoursSpreadOffsetMs("member-a", 1_500)).toBe(1_108);
  });

  test("the sub-second remainder of a longer window is part of the spread", () => {
    // fnv1a("member-1") is 785448705: 785448705 % 90501 is 81027, past the
    // 90 whole seconds the old reading stopped at.
    expect(quietHoursSpreadOffsetMs("member-1", 90_500)).toBe(81_027);
  });

  test("a sub-second window and a refused window are unchanged", () => {
    expect(quietHoursSpreadOffsetMs("member-a", 500)).toBe(417);
    expect(quietHoursSpreadOffsetMs("member-a", 0)).toBe(0);
    expect(quietHoursSpreadOffsetMs("member-a", Number.NaN)).toBe(0);
    expect(quietHoursSpreadOffsetMs("member-a", Number.POSITIVE_INFINITY)).toBe(0);
  });

  test("every offset stays inside the window", () => {
    for (const key of ["a", "b", "member-1", "member-2", "member-3"]) {
      const offset = quietHoursSpreadOffsetMs(key, 1_500);
      expect(offset).toBeGreaterThanOrEqual(0);
      expect(offset).toBeLessThanOrEqual(1_500);
    }
  });
});
