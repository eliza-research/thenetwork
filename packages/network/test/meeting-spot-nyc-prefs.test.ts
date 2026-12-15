import { describe, expect, test } from "vitest";
import { meetingSpot, VENUES } from "../src/geo.ts";

const only = (id: string) => new Set(VENUES.filter(venue => venue.id !== id).map(venue => venue.id));

describe("meetingSpot NYC venue preferences", () => {
  test("a free-only budget is not sent to a paid museum", () => {
    const spot = meetingSpot(["Prospect Heights"], "social", [], false, "nyc", {
      excludeIds: only("brooklyn-museum"),
      maxBudgetTier: 0,
    });
    expect(spot).toBeUndefined();
  });

  test("a non-drinker is not sent to a cafe-district bar row", () => {
    const spot = meetingSpot(["Financial District"], "social", [], false, "nyc", {
      excludeIds: only("stone-street"),
      nonDrinker: true,
    });
    expect(spot).toBeUndefined();
  });

  test("a free public place still serves both preferences", () => {
    const spot = meetingSpot(["Midtown"], "social", [], false, "nyc", {
      excludeIds: only("bryant-park"),
      nonDrinker: true,
      maxBudgetTier: 0,
    });
    expect(spot?.venue.id).toBe("bryant-park");
  });
});
