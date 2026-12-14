import { describe, expect, test } from "vitest";
import { ZIPS, zipMiles } from "../src/apps/slop/geo.ts";

describe("sim-slop-zips-freeze", () => {
  test("sim-slop-zips-freeze", () => {
    expect(Object.isFrozen(ZIPS)).toBe(true); expect(Object.isFrozen(ZIPS[0])).toBe(true); const before = zipMiles(ZIPS[0]!.zip, ZIPS[1]!.zip); expect(() => { (ZIPS[0] as { lat: number }).lat = 0; }).toThrow(); expect(zipMiles(ZIPS[0]!.zip, ZIPS[1]!.zip)).toBe(before);
    expect(zipMiles(ZIPS[0]!.zip, ZIPS[0]!.zip)).toBe(0);
  });
});
