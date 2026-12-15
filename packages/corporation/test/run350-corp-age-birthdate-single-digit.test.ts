import { describe, expect, test } from "vitest";
import { parseBirthDate, ageFromBirthDate } from "../src/age-authority.ts";

describe("corp-age-birthdate-single-digit", () => {
  test("corp-age-birthdate-single-digit", () => {
    expect(parseBirthDate("2000-2-3")).toEqual({ year: 2000, month: 2, day: 3 });
    expect(ageFromBirthDate("2000-2-3", Date.UTC(2026, 1, 3))).toBe(26);
    expect(parseBirthDate("2000-13-3")).toBeNull();
    expect(parseBirthDate("2000-02-30")).toBeNull();
  });
});
