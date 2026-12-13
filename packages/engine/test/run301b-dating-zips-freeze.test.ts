import { describe, expect, test } from "vitest";
import { MARKET_ANCHOR_ZIP, SIM_HOME_ZIPS, ZIPS, zipCentroid } from "../src/packs/dating/zips.ts";

describe("dating zips freeze", () => {
  test("the centroid table, sim home zips and anchors are frozen", () => {
    expect(Object.isFrozen(ZIPS)).toBe(true);
    expect(Object.isFrozen(ZIPS[0])).toBe(true);
    expect(Object.isFrozen(SIM_HOME_ZIPS)).toBe(true);
    expect(Object.isFrozen(MARKET_ANCHOR_ZIP)).toBe(true);
    expect(() => (ZIPS[0] as { lat: number }).lat = 0).toThrow();
    expect(zipCentroid("10001")?.market).toBe("nyc");
    expect(MARKET_ANCHOR_ZIP.nyc).toBe("10003");
  });
});
