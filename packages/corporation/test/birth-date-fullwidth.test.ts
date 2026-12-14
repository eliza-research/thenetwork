import { describe, expect, test } from "vitest";
import { ageFromBirthDate, parseBirthDate } from "../src/age-authority.ts";

describe("parseBirthDate fullwidth spelling", () => {
  test("fullwidth digits and hyphen parse as the same date", () => {
    expect(parseBirthDate("２０００-０１-０２")).toEqual({ year: 2000, month: 1, day: 2 });
    expect(parseBirthDate("２０００－０１－０２")).toEqual({ year: 2000, month: 1, day: 2 });
    expect(ageFromBirthDate("２０００-０１-０２", Date.UTC(2026, 0, 2))).toBe(26);
  });
  test("impossible and ASCII dates keep their meaning", () => {
    expect(parseBirthDate("２０００-０２-３０")).toBeNull();
    expect(parseBirthDate("2000-01-02")).toEqual({ year: 2000, month: 1, day: 2 });
    expect(parseBirthDate("2000/01/02")).toBeNull();
  });
});
