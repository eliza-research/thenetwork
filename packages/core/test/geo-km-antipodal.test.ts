import { describe, expect, test } from "vitest";
import { km } from "../src/geo.ts";

describe("km at (near-)antipodal points", () => {
  test("does not return NaN when the haversine term rounds above 1", () => {
    const d = km({ lat: -71.21, lng: 0 }, { lat: 71.2100002, lng: 180 });
    expect(Number.isFinite(d)).toBe(true);
    expect(d).toBeCloseTo(Math.PI * 6371, 3);
  });

  test("exact antipodes are half the Earth's circumference", () => {
    expect(km({ lat: -88.2, lng: 0 }, { lat: 88.2, lng: 180 })).toBeCloseTo(Math.PI * 6371, 6);
    expect(km({ lat: 0, lng: 0 }, { lat: 0, lng: 180 })).toBeCloseTo(Math.PI * 6371, 6);
  });

  test("ordinary distances are unchanged", () => {
    expect(km({ lat: 40.7128, lng: -74.006 }, { lat: 40.7128, lng: -74.006 })).toBe(0);
    expect(km({ lat: 0, lng: 0 }, { lat: 0, lng: 90 })).toBeCloseTo((Math.PI * 6371) / 2, 6);
  });
});
