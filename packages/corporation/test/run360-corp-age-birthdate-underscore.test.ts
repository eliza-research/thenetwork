import { describe, expect, test } from "vitest";
import { parseBirthDate } from "../src/age-authority.ts";

describe("corp-age-birthdate-underscore", () => {
  test("corp-age-birthdate-underscore", () => {
    expect(parseBirthDate("2000_01_02")).toEqual({ year: 2000, month: 1, day: 2 });
    expect(parseBirthDate("2000-01-02")).toEqual({ year: 2000, month: 1, day: 2 });
    expect(parseBirthDate("2000_13_02")).toBeNull();
  });
});
