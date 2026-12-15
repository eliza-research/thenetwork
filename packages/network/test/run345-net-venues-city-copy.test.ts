import { describe, expect, test } from "vitest";
import { cityNeighborhoods, venuesForCity } from "../src/geo.ts";

describe("net-venues-city-copy", () => {
  test("net-venues-city-copy", () => {
    const venues = venuesForCity("nyc"); const venueCount = venues.length; venues.pop();
    expect(venuesForCity("nyc")).toHaveLength(venueCount);
    const hoods = cityNeighborhoods("nyc"); const hoodCount = hoods.length; hoods.pop();
    expect(cityNeighborhoods("nyc")).toHaveLength(hoodCount);
    const row = venuesForCity("nyc")[0]!; const originalName = row.name; row.name = "mutated";
    expect(venuesForCity("nyc")[0]?.name).toBe(originalName);
    const tagged = venuesForCity("nyc")[0]!; tagged.tags.push("polluted");
    expect(venuesForCity("nyc")[0]?.tags).not.toContain("polluted");
  });
});
