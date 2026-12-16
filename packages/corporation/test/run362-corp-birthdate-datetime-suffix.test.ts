import { describe, expect, test } from "vitest";
import { parseBirthDate } from "../src/age-authority.ts";

describe("corp-birthdate-datetime-suffix", () => {
  test("corp-birthdate-datetime-suffix", () => {
    expect(parseBirthDate("2000-01-02T00:00:00.000Z")).toEqual({ year: 2000, month: 1, day: 2 });
    expect(parseBirthDate("2000-01-02")).toEqual({ year: 2000, month: 1, day: 2 });
    expect(parseBirthDate("2000-13-02T00:00:00Z")).toBeNull();
  });
});
