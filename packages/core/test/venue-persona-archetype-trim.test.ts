import { describe, expect, test } from "vitest";
import { computeVenuePersonaScore } from "../src/venues.ts";
const venue = {
  personaPriors: { artist: { alpha: 9, beta: 1 }, default: { alpha: 2, beta: 2 } },
  yelpRating: 4,
} as never;
describe("computeVenuePersonaScore archetype normalisation", () => {
  test("padded, duplicated and blank archetypes count once", () => {
    expect(computeVenuePersonaScore(venue, [" artist ", "artist", " "]))
      .toBe(computeVenuePersonaScore(venue, ["artist"]));
    expect(computeVenuePersonaScore(venue, ["artist"])).toBe(90);
  });
  test("controls: no archetypes uses the default prior", () => {
    expect(computeVenuePersonaScore(venue, [])).toBe(50);
  });
});
