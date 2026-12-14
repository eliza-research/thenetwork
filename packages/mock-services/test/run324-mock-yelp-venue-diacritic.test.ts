import { describe, expect, test } from "vitest";
import { yelpVenueQuery } from "../src/services/venue-search.ts";

describe("mock-yelp-venue-diacritic", () => {
  test("mock-yelp-venue-diacritic", () => {
    expect(yelpVenueQuery({ name: "Cafe Luna" }).matches("Café Luna!")).toBe(true);
    expect(yelpVenueQuery({ name: "Cafe Luna" }).matches("Cafe Luna")).toBe(true);
    expect(yelpVenueQuery({ name: "Cafe Luna" }).matches("Cafe Sol")).toBe(false);
  });
});
