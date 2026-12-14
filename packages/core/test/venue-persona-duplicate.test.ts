import { describe, expect, test } from "vitest";
import { computeVenuePersonaScore } from "../src/venues.ts";
const venue = {
  personaPriors: {
    default: { alpha: 2, beta: 2 },
    foodie: { alpha: 18, beta: 2 },
    quiet: { alpha: 2, beta: 18 },
  },
  yelpRating: 4,
} as never;
describe("computeVenuePersonaScore duplicate archetypes", () => {
  test("a repeated archetype counts once", () => {
    expect(computeVenuePersonaScore(venue, ["foodie", "quiet"])).toBe(50);
    expect(computeVenuePersonaScore(venue, ["foodie", "foodie", "quiet"])).toBe(50);
    expect(computeVenuePersonaScore(venue, ["quiet", "quiet", "quiet", "foodie"])).toBe(50);
  });
  test("single and unknown archetypes are unchanged", () => {
    expect(computeVenuePersonaScore(venue, ["foodie"])).toBe(90);
    expect(computeVenuePersonaScore(venue, [])).toBe(50);
  });
});
