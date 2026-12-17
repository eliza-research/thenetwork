import { describe, expect, it } from "vitest";
import { googleSearchCircle } from "../src/services/venue-search.ts";

const center = { latitude: 40.73, longitude: -74 };

describe("googleSearchCircle radius", () => {
  it("a circle without a radius is invalid, not a zero-radius circle", () => {
    expect(googleSearchCircle({ circle: { center } })).toBeNull();
  });

  it("a circle with a radius still reads as that circle", () => {
    expect(googleSearchCircle({ circle: { center, radius: 10_000 } })).toEqual({
      ...center,
      radius: 10_000,
    });
    expect(googleSearchCircle({ circle: { center, radius: 0 } })).toEqual({ ...center, radius: 0 });
  });

  it("no region and a rectangle region still read as no circle", () => {
    expect(googleSearchCircle(undefined)).toBeUndefined();
    expect(googleSearchCircle({ rectangle: { low: center, high: center } })).toBeUndefined();
  });
});
