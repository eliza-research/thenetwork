import { describe, expect, it } from "vitest";
import { zipInfo, zipMiles } from "../src/apps/slop/geo.ts";

describe("zipMiles", () => {
  it("near-antipodal centroids measure half the circumference, not NaN", () => {
    zipInfo.set("00000", { zip: "00000", city: "nyc", area: "fixture", lat: 39.87720582134085, lon: -97.64560034263705 });
    zipInfo.set("00001", { zip: "00001", city: "nyc", area: "fixture", lat: -39.87720582045031, lon: 82.35439965736295 });
    try {
      const miles = zipMiles("00000", "00001");
      expect(Number.isFinite(miles)).toBe(true);
      expect(miles).toBeCloseTo(Math.PI * 3958.8, 0);
    } finally {
      zipInfo.delete("00000");
      zipInfo.delete("00001");
    }
  });

  it("keeps the same-zip and unknown-zip readings", () => {
    expect(zipMiles("10003", "10003")).toBe(0);
    expect(zipMiles("10003", "00000")).toBe(Infinity);
  });
});
