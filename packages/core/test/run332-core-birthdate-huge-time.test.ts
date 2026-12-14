import { describe, expect, test } from "vitest";
import { earliestDayKeyOf, latestDayKeyOf } from "../src/birth-date.ts";

describe("core-birthdate-huge-time", () => {
  test("core-birthdate-huge-time", () => {
    expect(() => earliestDayKeyOf(1e16)).toThrow(RangeError); expect(() => latestDayKeyOf(-1e16)).toThrow(RangeError);
    expect(earliestDayKeyOf(Date.UTC(2026, 0, 2, 12))).toBe(20260102); expect(latestDayKeyOf(Date.UTC(2026, 0, 2, 12))).toBe(20260103);
  });
});
