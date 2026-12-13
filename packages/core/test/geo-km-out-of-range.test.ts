import { describe, expect, it } from "vitest";
import { km } from "../src/geo.ts";

describe("km coordinate range", () => {
  it("returns NaN for impossible coordinates and a distance for real ones", () => {
    expect(km({ lat: 200, lng: 0 }, { lat: 200, lng: 1 })).toBeNaN();
    expect(km({ lat: 40.7, lng: -74 }, { lat: 40.8, lng: -74 })).toBeGreaterThan(10);
    expect(km({ lat: 0, lng: 0 }, { lat: 0, lng: 0 })).toBe(0);
  });
});
