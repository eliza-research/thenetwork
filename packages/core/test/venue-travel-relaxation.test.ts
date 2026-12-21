import { describe, expect, test } from "vitest";
import { seedVenuesForCity } from "../src/cities.ts";
import { fromLocal } from "../src/time.ts";
import type { MemberVenuePrefs } from "../src/types.ts";
import { rankVenuesForMatch } from "../src/venues.ts";

const prefs = (id: string, maxTravelMinutes?: number): MemberVenuePrefs => ({
  memberId: id, age: 29, drinksAlcohol: true, vegetarian: false, vegan: false,
  wheelchairNeeded: false, maxBudgetTier: 2, visitedVenueIds: [], rejectedVenueIds: [],
  ...(maxTravelMinutes ? { maxTravelMinutes } : {}),
});

describe("travel limit relaxation", () => {
  test("loose member limit does not drop midpoint relaxation", () => {
    const start = fromLocal(2026, 11, 18, 14, "America/New_York");
    const rank = (limit?: number) => rankVenuesForMatch(seedVenuesForCity("nyc"), {
      city: "nyc", memberAreas: ["Astoria / LIC", "Williamsburg"],
      members: [prefs("a", limit), prefs("b", limit)], startMs: start, mode: "love",
    }, start).map(c => c.venue.id);
    expect(rank()).toContain("nyc-qahwah-house-williamsburg");
    expect(rank(45)).toContain("nyc-qahwah-house-williamsburg");
    expect(rank(20)).not.toContain("nyc-qahwah-house-williamsburg");
  });
});
