import { describe, expect, test } from "vitest";
import { parseBirthDate } from "../src/age-authority.ts";

describe("corp-age-birthdate-compact", () => {
  test("corp-age-birthdate-compact", () => {
    expect(parseBirthDate("20000102")).toEqual({ year: 2000, month: 1, day: 2 });
    expect(parseBirthDate("2000-01-02")).toEqual({ year: 2000, month: 1, day: 2 });
    expect(parseBirthDate("20001302")).toBeNull();
  });
});
