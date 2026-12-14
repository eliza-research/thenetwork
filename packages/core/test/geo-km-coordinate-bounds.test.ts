import { describe, expect, test } from "vitest";
import { km } from "../src/geo.ts";

describe("km coordinate bounds", () => {
  test("coordinates outside the globe have no distance", () => {
    expect(km({ lat: 91, lng: 0 }, { lat: 40, lng: -74 })).toBeNaN();
    expect(km({ lat: 40, lng: -181 }, { lat: 40, lng: -74 })).toBeNaN();
    expect(km({ lat: Infinity, lng: 0 }, { lat: 40, lng: -74 })).toBeNaN();
    expect(km({ lat: 40, lng: NaN }, { lat: 40, lng: -74 })).toBeNaN();
  });

  test("poles, the antimeridian, and ordinary points keep their distance", () => {
    expect(km({ lat: 90, lng: 0 }, { lat: -90, lng: 180 })).toBeCloseTo(Math.PI * 6371, 6);
    expect(km({ lat: 0, lng: -180 }, { lat: 0, lng: 180 })).toBeCloseTo(0, 6);
    expect(km({ lat: 40.7128, lng: -74.006 }, { lat: 40.7128, lng: -74.006 })).toBe(0);
  });
});
