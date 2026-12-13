import { describe, expect, test } from "vitest";
import { isQuietAt } from "../src/quiet-hours.ts";
describe("quiet window validation", () => {
  test("fractional, out-of-range and NaN hours refuse", () => {
    const noon = Date.UTC(2026, 10, 1, 17, 0, 0);
    expect(() => isQuietAt(noon, "America/New_York", { startHour: 21.5, endHour: 9 })).toThrow(RangeError);
    expect(() => isQuietAt(noon, "America/New_York", { startHour: 21, endHour: 25 })).toThrow(RangeError);
    expect(() => isQuietAt(noon, "America/New_York", { startHour: Number.NaN, endHour: 9 })).toThrow(RangeError);
    expect(isQuietAt(noon, "America/New_York", { startHour: 21, endHour: 9 })).toBe(false);
  });
});
