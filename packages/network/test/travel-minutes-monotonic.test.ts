import { describe, expect, test } from "vitest";
import { travelMinutes, type Neighborhood } from "../src/geo.ts";

const at = (lat: number): Neighborhood => ({ name: `lat-${lat}`, borough: "Manhattan", lat, lng: -73.99 });

describe("travelMinutes around the walk/transit crossover", () => {
  test("a farther same-borough trip is never estimated faster than a nearer one", () => {
    // Pure latitude offsets from 40.75: ~1.19 km and ~1.21 km.
    const nearer = travelMinutes(at(40.75), at(40.7607));
    const farther = travelMinutes(at(40.75), at(40.76088));
    expect(nearer).toBeLessThanOrEqual(farther);
    // Both take the subway-ish estimate: round(8 + 3.2 * d) = 12 either way.
    expect(nearer).toBe(12);
    expect(farther).toBe(12);
  });

  test("a short hop still walks", () => {
    // ~0.50 km: walking round(0.5 * 12) = 6 beats the 8-minute transit overhead.
    expect(travelMinutes(at(40.75), at(40.7545))).toBe(6);
    expect(travelMinutes(at(40.75), at(40.75))).toBe(0);
  });
});
