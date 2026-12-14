import { describe, expect, test } from "vitest";
import { utcDayKey, utcIsoString } from "../src/age-authority.ts";

describe("corp-utc-iso-nonfinite", () => {
  test("corp-utc-iso-nonfinite", () => {
    expect(() => utcDayKey(Number.NaN)).toThrow(RangeError);
    expect(() => utcIsoString(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(utcDayKey(0)).toBe("1970-01-01");
  });
});
