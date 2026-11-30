import { describe, expect, test } from "vitest";
import { LAUNCH_CITIES, seedVenuesForCity } from "@thenetwork/core";
import { seedVenueToGeoVenue } from "../src/geo.ts";
import { planVenuesForCity } from "../src/plans.ts";

const ACTIVITY_REQUIRED_KIND: Record<string, string> = {
  museum_visit: "museum",
  library_games: "library",
  rec_center_games: "rec_center",
  park_picnic: "park",
};

describe("planVenuesForCity venue-kind activity compatibility", () => {
  test("never assigns kind-restricted activities to mismatched venue kinds in non-NYC cities", () => {
    for (const city of LAUNCH_CITIES) {
      if (city === "nyc") continue;
      const geoById = new Map(
        seedVenuesForCity(city).map(raw => [raw.id, seedVenueToGeoVenue(raw)]),
      );
      const venues = planVenuesForCity(city);
      expect(venues.length).toBeGreaterThan(0);

      for (const venue of venues) {
        const geo = geoById.get(venue.id);
        expect(geo).toBeDefined();
        for (const activity of venue.activities) {
          const requiredKind = ACTIVITY_REQUIRED_KIND[activity];
          if (requiredKind) {
            expect(geo!.kind, `${city}:${venue.id} (${venue.name}) assigned ${activity}`).toBe(requiredKind);
          }
        }
      }
    }
  });
});
