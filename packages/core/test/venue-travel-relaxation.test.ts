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
  const start = fromLocal(2026, 11, 18, 14, "America/New_York");
  const rank = (a?: number, b?: number, overrideTravelLimitMin?: number) =>
    rankVenuesForMatch(seedVenuesForCity("nyc"), {
      city: "nyc", memberAreas: ["Astoria / LIC", "Williamsburg"],
      members: [prefs("a", a), prefs("b", b)], startMs: start, mode: "love",
      ...(overrideTravelLimitMin !== undefined ? { overrideTravelLimitMin } : {}),
    }, start).map(c => c.venue.id);
  const relaxedVenue = "nyc-qahwah-house-williamsburg";

  test("loose member limit does not drop midpoint relaxation", () => {
    expect(rank()).toContain(relaxedVenue);
    expect(rank(45, 45)).toContain(relaxedVenue);
    expect(rank(20, 20)).not.toContain(relaxedVenue);
  });

  test("asymmetric member limits bind by the minimum, in either order", () => {
    expect(rank(45, 20)).not.toContain(relaxedVenue);
    expect(rank(20, 45)).not.toContain(relaxedVenue);
    expect(rank(30, 45)).toContain(relaxedVenue);
    expect(rank(45, 30)).toContain(relaxedVenue);
    expect(rank(45, 29)).not.toContain(relaxedVenue);
    expect(rank(29, 45)).not.toContain(relaxedVenue);
  });

  test("override value bounds the result even with loose member limits", () => {
    expect(rank(45, 45, 10)).not.toContain(relaxedVenue);
    expect(rank(45, 45, 29)).not.toContain(relaxedVenue);
    expect(rank(45, 45, 30)).toContain(relaxedVenue);
  });
});
