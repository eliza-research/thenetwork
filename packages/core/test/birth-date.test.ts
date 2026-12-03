import { describe, expect, it } from "vitest";
import { birthKeyOfParts } from "../src/birth-date.ts";

describe("birthKeyOfParts", () => {
  it("accepts valid 4-digit dates and rejects invalid calendar dates", () => {
    expect(birthKeyOfParts(1995, 2, 28)).toBe(19950228);
    expect(birthKeyOfParts(2000, 2, 29)).toBe(20000229);
    expect(birthKeyOfParts(1995, 2, 29)).toBeUndefined();
    expect(birthKeyOfParts(-1, 1, 1)).toBeUndefined();
  });

  it("handles years 0..99 without Date.UTC remapping them to 1900..1999", () => {
    expect(birthKeyOfParts(0, 2, 29)).toBe(229);
    expect(birthKeyOfParts(50, 1, 15)).toBe(500115);
    expect(birthKeyOfParts(99, 12, 31)).toBe(991231);
    expect(birthKeyOfParts(50, 2, 29)).toBeUndefined();
  });
});
