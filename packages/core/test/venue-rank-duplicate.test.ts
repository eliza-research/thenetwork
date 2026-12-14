import { describe, expect, test } from "vitest";
import { seedVenuesForCity } from "../src/cities.ts";
import { fromLocal } from "../src/time.ts";
import type { MemberVenuePrefs } from "../src/types.ts";
import { pickPrimaryAndBackupVenue, rankVenuesForMatch } from "../src/venues.ts";

const adult = (memberId: string): MemberVenuePrefs => ({
  memberId,
  age: 29,
  drinksAlcohol: true,
  vegetarian: false,
  vegan: false,
  wheelchairNeeded: false,
  maxBudgetTier: 3,
  visitedVenueIds: [],
  rejectedVenueIds: [],
});

const startMs = fromLocal(2026, 10, 14, 15, "America/New_York");
const request = {
  city: "nyc",
  memberAreas: ["West Village", "SoHo"],
  members: [adult("a"), adult("b")],
  startMs,
  mode: "date" as const,
  app: "slop" as const,
};

describe("venue ranking duplicate venue", () => {
  test("ranks a repeated venue once, so primary and backup differ", () => {
    const venues = seedVenuesForCity("nyc");
    const ranked = rankVenuesForMatch([...venues, ...venues], request, startMs);
    const ids = ranked.map(c => c.venue.id);
    expect(new Set(ids).size).toBe(ids.length);
    const pick = pickPrimaryAndBackupVenue([...venues, ...venues], request, startMs);
    expect(pick.backup?.venue.id).not.toBe(pick.primary?.venue.id);
  });

  test("still ranks the distinct venue list", () => {
    const venues = seedVenuesForCity("nyc");
    const ranked = rankVenuesForMatch(venues, request, startMs);
    expect(ranked.length).toBeGreaterThan(1);
  });
});
