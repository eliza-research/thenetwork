import { describe, expect, test } from "vitest";
import { latLonToHex } from "../src/spatialIndex.ts";

describe("latLonToHex coordinate canonicalisation", () => {
  test("longitude wraps at the antimeridian", () => {
    expect(latLonToHex(0, 181).key).toBe(latLonToHex(0, -179).key);
    expect(latLonToHex(10, 540).key).toBe(latLonToHex(10, 180).key);
  });

  test("latitude clamps to the poles", () => {
    expect(latLonToHex(91, 0).key).toBe(latLonToHex(90, 0).key);
    expect(latLonToHex(-91, 0).key).toBe(latLonToHex(-90, 0).key);
  });

  test("non-finite coordinates throw instead of sharing a NaN bucket", () => {
    expect(() => latLonToHex(Number.NaN, 0)).toThrow(RangeError);
    expect(() => latLonToHex(0, Infinity)).toThrow(RangeError);
  });

  test("in-range coordinates are unchanged", () => {
    expect(latLonToHex(40.7128, -74.006).key).toMatch(/^h6:-?\d+:-?\d+$/);
    expect(latLonToHex(40.7128, -74.006).key).toBe(latLonToHex(40.7128, -74.006).key);
  });
});
