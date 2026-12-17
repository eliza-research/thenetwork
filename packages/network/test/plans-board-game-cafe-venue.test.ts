import { describe, expect, test } from "vitest";
import { LAUNCH_CITIES, seedVenuesForCity } from "@thenetwork/core";
import { seedVenueToGeoVenue } from "../src/geo.ts";
import { planVenuesForCity } from "../src/plans.ts";

describe("planVenuesForCity board game cafes", () => {
  test("a seed board game cafe is a plan venue for the board-game-cafe activity", () => {
    const venues = LAUNCH_CITIES.flatMap(city => planVenuesForCity(city));
    const cafe = venues.find(venue => venue.id === "chi-snakes-and-lattes");
    expect(cafe?.activities).toEqual(["board_game_cafe"]);
  });

  test("the board-game-cafe activity only lands on cafe-district venues", () => {
    for (const city of LAUNCH_CITIES) {
      if (city === "nyc") continue;
      const geoById = new Map(
        seedVenuesForCity(city).map(raw => [raw.id, seedVenueToGeoVenue(raw)]),
      );
      for (const venue of planVenuesForCity(city)) {
        if (venue.activities.includes("board_game_cafe")) {
          expect(geoById.get(venue.id)?.kind, `${city}:${venue.id}`).toBe("cafe_district");
        }
      }
    }
    // The curated NYC table has no cafe-district games venue, so nothing changes there.
    expect(planVenuesForCity("nyc").some(venue => venue.activities.includes("board_game_cafe"))).toBe(false);
  });
});
