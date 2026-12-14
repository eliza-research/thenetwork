import { describe, expect, test } from "vitest";
import { yelpSearchParams } from "../src/services/venue-search.ts";

describe("yelpSearchParams decimal numbers", () => {
  test("hex and exponent spellings are not coordinates or counts", () => {
    expect(yelpSearchParams(new URLSearchParams("latitude=0x28&longitude=-73.9"))).toBeNull();
    expect(yelpSearchParams(new URLSearchParams("latitude=4.07e1&longitude=-73.9"))).toBeNull();
    const fallback = yelpSearchParams(new URLSearchParams("radius=0x2710&limit=0x10&offset=1e1"));
    expect(fallback).toMatchObject({ radius: 10_000, limit: 20, offset: 0 });
  });
  test("plain decimal values still parse", () => {
    const parsed = yelpSearchParams(new URLSearchParams("latitude=40.7&longitude=-73.9&radius=500&limit=5&offset=2"));
    expect(parsed).toEqual({ center: { latitude: 40.7, longitude: -73.9 }, radius: 500, limit: 5, offset: 2 });
    expect(yelpSearchParams(new URLSearchParams("latitude=.5&longitude=-.25"))?.center).toEqual({ latitude: 0.5, longitude: -0.25 });
  });
});
