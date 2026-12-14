import { describe, expect, test } from "vitest";
import { CITY_ANCHOR_ZIP, SLOP_CITIES, SLOP_DEFAULT_CITIES, ZIPS, zipInfo } from "../src/apps/slop/geo.ts";

describe("slop geo tables", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(SLOP_CITIES)).toBe(true);
    expect(Object.isFrozen(SLOP_DEFAULT_CITIES)).toBe(true);
    expect(Object.isFrozen(ZIPS)).toBe(true);
    expect(Object.isFrozen(CITY_ANCHOR_ZIP)).toBe(true);
    expect(zipInfo.get(ZIPS[0]!.zip)).toBe(ZIPS[0]);
    expect(() => (zipInfo as Map<string, unknown>).set("00000", undefined)).toThrow(TypeError);
  });
});
