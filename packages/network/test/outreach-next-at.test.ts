import { describe, expect, test } from "vitest";
import { nextAt } from "../src/outreach.ts";

describe("nextAt hour validation", () => {
  const t = Date.UTC(2026, 0, 5, 12, 0);
  test("a valid quarter hour still resolves", () => {
    expect(nextAt(t, 12, () => true, "UTC")).toBe(t);
    expect(nextAt(t, 12.5, () => true, "UTC")).toBe(t + 30 * 60_000);
  });
  test("an hour the quarter-hour scan can never land on is refused, not t + DAY", () => {
    for (const h of [24, -1, 12.1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => nextAt(t, h, () => true, "UTC")).toThrow(RangeError);
    }
  });
});
