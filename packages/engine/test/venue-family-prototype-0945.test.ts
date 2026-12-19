import { describe, expect, test } from "vitest";
import { NEIGHBORHOODS, nycVenues } from "../src/packs/friendship/geo.ts";

const activity = (family: string) => ({
  id: "coffee", family, label: "a coffee", setting: "indoor", ageMin: 0,
  costTier: 1 as const, allAges: true, adultPlans: true,
});

describe("nycVenues family density", () => {
  test("a family named like an Object member uses the default density", () => {
    for (const family of ["constructor", "toString", "hasOwnProperty"]) {
      const venues = nycVenues([activity(family)]);
      expect(venues.length).toBeGreaterThan(0);
      expect(venues.length).toBeLessThan(NEIGHBORHOODS.length);
    }
  });

  test("a known family keeps its density", () => {
    expect(nycVenues([activity("food")]).length).toBeGreaterThan(0);
    expect(nycVenues([activity("tech")])).toEqual([]);
  });
});
