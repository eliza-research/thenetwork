import { describe, expect, test } from "vitest";
import { yelpSearchParams } from "../src/services/venue-search.ts";

describe("mock-yelp-hex-coordinates", () => {
  test("mock-yelp-hex-coordinates", () => {
    expect(yelpSearchParams(new URLSearchParams("latitude=0x28&longitude=-74"))).toBeNull();
    expect(yelpSearchParams(new URLSearchParams("latitude=40.7&longitude=-74"))?.center).toEqual({ latitude: 40.7, longitude: -74 });
  });
});
