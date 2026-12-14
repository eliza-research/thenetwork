import { describe, expect, test } from "vitest";
import { yelpSearchParams } from "../src/services/venue-search.ts";

describe("mock-yelp-blank-coordinates", () => {
  test("mock-yelp-blank-coordinates", () => {
    expect(yelpSearchParams(new URLSearchParams("latitude=&longitude="))).not.toBeNull();
    expect(yelpSearchParams(new URLSearchParams("latitude=abc&longitude=1"))).toBeNull();
  });
});
