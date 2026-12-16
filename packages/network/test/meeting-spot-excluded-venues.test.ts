import { describe, expect, test } from "vitest";
import { meetingSpot, VENUES } from "../src/geo.ts";

describe("meetingSpot excluded venues", () => {
  test("returns no spot when every curated venue is excluded", () => {
    const excludeIds = new Set(VENUES.map(venue => venue.id));
    expect(meetingSpot(["Midtown"], "social", [], false, "nyc", { excludeIds })).toBeUndefined();
  });

  test("still picks the one venue that is not excluded", () => {
    const kept = VENUES.find(venue => venue.id === "bryant-park")!;
    const excludeIds = new Set(VENUES.filter(venue => venue.id !== kept.id).map(venue => venue.id));
    const spot = meetingSpot(["Midtown"], "social", [], false, "nyc", { excludeIds });
    expect(spot?.venue.id).toBe(kept.id);
  });

  test("picks a curated venue when nothing is excluded", () => {
    const spot = meetingSpot(["Midtown"], "social", [], false, "nyc");
    expect(spot).toBeDefined();
    expect(VENUES.some(venue => venue.id === spot!.venue.id)).toBe(true);
  });

  test("honours a budget tier in NYC instead of ignoring it", () => {
    // No seed venue is free (tier 0), so a tier-0 budget finds no spot;
    // the curated pool used to answer anyway, ignoring the preference.
    expect(meetingSpot(["Midtown"], "social", [], false, "nyc", { maxBudgetTier: 0 })).toBeUndefined();
    const spot = meetingSpot(["Midtown"], "social", [], false, "nyc", { nonDrinker: true, maxBudgetTier: 1 });
    expect(spot).toBeDefined();
    expect(spot!.venue.id.startsWith("nyc-")).toBe(true);
  });

  test("returns no spot when a supplied venue pool has no eligible venue", () => {
    expect(meetingSpot([], "social", [], false, "nyc", { venues: [] })).toBeUndefined();
  });
});
