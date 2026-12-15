import { describe, expect, test } from "vitest";
import { ageStandingOf } from "../src/pg-store.ts";

describe("plat-age-readings-null", () => {
  test("plat-age-readings-null", () => {
    const row = (lower: unknown, youngest: unknown) => ({ id: null, floor_lowest_age: 21, floor_at: 1000, floor_birth_lower: lower, floor_birth_upper: 20050101, floor_birth_youngest: youngest }) as never;
    expect(ageStandingOf(row(null, null)).floor?.readings).toBeNull();
    expect(ageStandingOf(row("", "  ")).floor?.readings).toBeNull();
    expect(ageStandingOf(row(20040101, 20050101)).floor?.readings).toEqual({ lower: 20040101, upper: 20050101, youngest: 20050101 });
    expect(ageStandingOf(row(20050101.5, 20050101)).floor?.readings).toBeNull(); expect(ageStandingOf(row("0x1312d00", 20050101)).floor?.readings).toBeNull(); expect(ageStandingOf(row(0, 20050101)).floor?.readings).toBeNull();
  });
});
