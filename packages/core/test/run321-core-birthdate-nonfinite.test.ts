import { describe, expect, test } from "vitest";
import { earliestDayKeyOf, latestDayKeyOf } from "../src/birth-date.ts";

describe("core-birthdate-nonfinite", () => {
  test("core-birthdate-nonfinite", () => {
    expect(() => earliestDayKeyOf(Number.NaN)).toThrow(RangeError);
    expect(() => latestDayKeyOf(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(earliestDayKeyOf(0)).toBe(19691231);
    expect(latestDayKeyOf(0)).toBe(19700101);
  });
});
