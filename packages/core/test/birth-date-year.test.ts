import { describe, expect, it } from "vitest";
import { birthKeyOfParts } from "../src/birth-date.ts";

describe("birthKeyOfParts", () => {
  it("reads a real date in a year under 100 as that year, not a 19xx date", () => {
    expect(birthKeyOfParts(99, 1, 2)).toBe(990102);
    expect(birthKeyOfParts(4, 2, 29)).toBe(40229);
    expect(birthKeyOfParts(0, 2, 29)).toBe(229);
  });

  it("still rejects dates that do not exist, in any year", () => {
    expect(birthKeyOfParts(99, 2, 29)).toBeUndefined();
    expect(birthKeyOfParts(1900, 2, 29)).toBeUndefined();
    expect(birthKeyOfParts(2023, 2, 29)).toBeUndefined();
    expect(birthKeyOfParts(2023, 4, 31)).toBeUndefined();
    expect(birthKeyOfParts(2023, 13, 1)).toBeUndefined();
  });

  it("keeps ordinary modern birth dates unchanged", () => {
    expect(birthKeyOfParts(1999, 1, 2)).toBe(19990102);
    expect(birthKeyOfParts(2000, 2, 29)).toBe(20000229);
  });
});
