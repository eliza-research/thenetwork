import { describe, expect, test } from "vitest";
import { parseBirthDate } from "../src/age-authority.ts";

describe("corp-age-birthdate-slash", () => {
  test("corp-age-birthdate-slash", () => {
    expect(parseBirthDate("2000/01/02")).toEqual({ year: 2000, month: 1, day: 2 });
    expect(parseBirthDate("2000-13-02")).toBeNull();
    expect(parseBirthDate("02/01/2000")).toBeNull();
  });
});
