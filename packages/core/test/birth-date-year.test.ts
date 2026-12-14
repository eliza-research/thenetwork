import { describe, expect, test } from "vitest";
import { birthKeyOfParts } from "../src/birth-date.ts";

describe("birthKeyOfParts", () => {
  test("years below 100 round-trip instead of mapping onto 1900-1999", () => {
    expect(birthKeyOfParts(99, 1, 2)).toBe(990102);
    expect(birthKeyOfParts(1, 12, 31)).toBe(11231);
    expect(birthKeyOfParts(0, 2, 29)).toBe(229);
  });

  test("ordinary and leap years are unchanged", () => {
    expect(birthKeyOfParts(2000, 2, 29)).toBe(20000229);
    expect(birthKeyOfParts(1990, 6, 15)).toBe(19900615);
  });

  test("impossible dates are still refused", () => {
    expect(birthKeyOfParts(1900, 2, 29)).toBeUndefined();
    expect(birthKeyOfParts(2023, 2, 29)).toBeUndefined();
    expect(birthKeyOfParts(2023, 13, 1)).toBeUndefined();
    expect(birthKeyOfParts(2023, 1, 0)).toBeUndefined();
    expect(birthKeyOfParts(10000, 1, 1)).toBeUndefined();
  });
});
