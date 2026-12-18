import { describe, expect, test } from "vitest";
import { CURATED_VENUE_PREFS, meetingSpot, VENUES } from "../src/geo.ts";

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

  test("the classification table covers exactly the curated venues", () => {
    expect(Object.keys(CURATED_VENUE_PREFS).sort()).toEqual(VENUES.map(venue => venue.id).sort());
  });

  test("free-entry venues misclassified by kind still serve a free budget", () => {
    for (const id of ["grand-army-greenmarket", "union-square-greenmarket", "bronx-museum"]) {
      const spot = meetingSpot(["Midtown"], "social", [], false, "nyc", {
        excludeIds: only(id),
        nonDrinker: true,
        maxBudgetTier: 0,
      });
      expect(spot?.venue.id).toBe(id);
    }
  });

  test("alcohol-centered food rows are excluded for a non-drinker, cafe streets are not", () => {
    const chelsea = meetingSpot(["Chelsea"], "social", [], false, "nyc", {
      excludeIds: only("chelsea-market"),
      nonDrinker: true,
    });
    expect(chelsea).toBeUndefined();
    const cortelyou = meetingSpot(["Flatbush"], "social", [], false, "nyc", {
      excludeIds: only("cortelyou-road"),
      nonDrinker: true,
      maxBudgetTier: 0,
    });
    expect(cortelyou).toBeUndefined();
    const cortelyouPaid = meetingSpot(["Flatbush"], "social", [], false, "nyc", {
      excludeIds: only("cortelyou-road"),
      nonDrinker: true,
      maxBudgetTier: 1,
    });
    expect(cortelyouPaid?.venue.id).toBe("cortelyou-road");
  });

  test("a paid-ferry park is not a free venue", () => {
    const spot = meetingSpot(["Financial District"], "social", [], false, "nyc", {
      excludeIds: only("governors-island"),
      maxBudgetTier: 0,
    });
    expect(spot).toBeUndefined();
  });
});
