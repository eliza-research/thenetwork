import { describe, expect, test } from "vitest";
import { parseBirthDate } from "../src/age-authority.ts";

describe("corp-age-birthdate-dots", () => {
  test("corp-age-birthdate-dots", () => {
    expect(parseBirthDate("2000.01.02")).toEqual({ year: 2000, month: 1, day: 2 });
    expect(parseBirthDate("2000-01-02")).toEqual({ year: 2000, month: 1, day: 2 });
    expect(parseBirthDate("02.01.2000")).toBeNull();
  });
});
