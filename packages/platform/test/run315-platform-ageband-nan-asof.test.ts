import { describe, expect, test } from "vitest";
import { ageBandFromBirthDate } from "../src/age-assurance.ts";

describe("platform-ageband-nan-asof", () => {
  test("platform-ageband-nan-asof", () => {
    expect(ageBandFromBirthDate("2000-01-01", Number.NaN)).toBeNull();
    expect(ageBandFromBirthDate("2000-01-01", Date.UTC(2026, 0, 2))).toBe("adult_18_plus");
  });
});
