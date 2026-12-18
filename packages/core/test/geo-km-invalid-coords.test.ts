import { describe, expect, test } from "vitest";
import { km } from "../src/geo.ts";

describe("km with invalid coordinates", () => {
  test("out-of-range and non-finite points have no distance", () => {
    const nyc = { lat: 40.7128, lng: -74.006 };
    expect(km({ lat: 200, lng: 0 }, nyc)).toBeNaN();
    expect(km(nyc, { lat: 40.7128, lng: 999 })).toBeNaN();
    expect(km({ lat: NaN, lng: 0 }, nyc)).toBeNaN();
    expect(km(nyc, { lat: Infinity, lng: 0 })).toBeNaN();
    expect(km({ lat: -90.0001, lng: 0 }, nyc)).toBeNaN();
  });

  test("the poles, the antimeridian and ordinary points are unchanged", () => {
    expect(km({ lat: 90, lng: 0 }, { lat: -90, lng: 180 })).toBeCloseTo(Math.PI * 6371, 6);
    expect(km({ lat: 0, lng: -180 }, { lat: 0, lng: 180 })).toBe(0);
    expect(km({ lat: 40.7128, lng: -74.006 }, { lat: 40.7128, lng: -74.006 })).toBe(0);
  });
});
