import { describe, expect, test } from "vitest";
import { ageFromBirthDate } from "../src/age-authority.ts";

describe("corp-age-nan-now", () => {
  test("corp-age-nan-now", () => {
    expect(ageFromBirthDate("2000-01-01", NaN)).toBeNull();
    expect(ageFromBirthDate("2000-01-01", Infinity)).toBeNull();
    expect(ageFromBirthDate("2000-01-01", Date.UTC(2026, 0, 2))).toBe(26);
  });
});
