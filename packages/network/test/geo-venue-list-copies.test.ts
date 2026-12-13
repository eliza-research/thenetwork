import { describe, expect, test } from "vitest";
import { cityNeighborhoods, venuesForCity } from "../src/geo.ts";
describe("geo seed list copies", () => {
  test("mutating a returned list does not shrink the seed lists", () => {
    const venues = venuesForCity("nyc");
    const venueCount = venues.length;
    venues.length = 0;
    expect(venuesForCity("nyc")).toHaveLength(venueCount);
    const hoods = cityNeighborhoods("nyc");
    const hoodCount = hoods.length;
    hoods.length = 0;
    expect(cityNeighborhoods("nyc")).toHaveLength(hoodCount);
  });
});
