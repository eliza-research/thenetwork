import { describe, expect, test } from "vitest";
import { utcDayKey, utcIsoString } from "../src/age-authority.ts";

describe("corp-age-utc-iso-negative-year", () => {
  test("corp-age-utc-iso-negative-year", () => {
    const ms = -719_893 * 86_400_000;
    expect(utcDayKey(ms)).toBe("-0001-01-01");
    expect(utcIsoString(Date.UTC(2026, 0, 2, 3, 4, 5))).toBe("2026-01-02T03:04:05.000Z");
  });
});
