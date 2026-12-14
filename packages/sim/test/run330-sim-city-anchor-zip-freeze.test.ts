import { describe, expect, test } from "vitest";
import { CITY_ANCHOR_ZIP } from "../src/apps/slop/geo.ts";

describe("sim-city-anchor-zip-freeze", () => {
  test("sim-city-anchor-zip-freeze", () => {
    expect(Object.isFrozen(CITY_ANCHOR_ZIP)).toBe(true); expect(() => { (CITY_ANCHOR_ZIP as Record<string, string>).sf = "00000"; }).toThrow();
    expect(CITY_ANCHOR_ZIP).toEqual({ sf: "94103", nyc: "10003", la: "90026", chicago: "60607", miami: "33131" });
  });
});
