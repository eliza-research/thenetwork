import { describe, expect, test } from "vitest";
import { km } from "../src/geo.ts";

const nyc = { lat: 40.7128, lng: -74.006 };

describe("km with impossible coordinates", () => {
  test("fails closed with NaN instead of a plausible finite distance", () => {
    expect(km({ lat: 999, lng: 0 }, nyc)).toBeNaN();
    expect(km({ lat: 40, lng: 999 }, nyc)).toBeNaN();
    expect(km({ lat: -91, lng: 0 }, nyc)).toBeNaN();
    expect(km({ lat: Infinity, lng: 0 }, nyc)).toBeNaN();
    expect(km({ lat: 999, lng: 0 }, nyc) <= 0.8).toBe(false);
  });

  test("valid coordinates, poles and antipodes are unchanged", () => {
    expect(km(nyc, nyc)).toBe(0);
    expect(km({ lat: 0, lng: 0 }, { lat: 0, lng: 180 })).toBeCloseTo(Math.PI * 6371, 6);
    expect(Number.isFinite(km({ lat: 90, lng: 180 }, nyc))).toBe(true);
  });
});
