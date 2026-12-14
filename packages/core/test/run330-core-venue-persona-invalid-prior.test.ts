import { describe, expect, test } from "vitest";
import { computeVenuePersonaScore } from "../src/venues.ts";

describe("core-venue-persona-invalid-prior", () => {
  test("core-venue-persona-invalid-prior", () => {
    const venue = { personaPriors: { default: { alpha: 8, beta: 2 }, bad: { alpha: -5, beta: 2 }, zero: { alpha: 0, beta: 0 } }, yelpRating: 4 } as never; expect(computeVenuePersonaScore(venue, ["bad"])).toBe(80); expect(computeVenuePersonaScore(venue, ["zero"])).toBe(80); expect(computeVenuePersonaScore(venue, ["toString"])).toBe(80);
    const good = { personaPriors: { default: { alpha: 8, beta: 2 }, keen: { alpha: 9, beta: 1 } }, yelpRating: 4 } as never; expect(computeVenuePersonaScore(good, ["keen"])).toBe(90); expect(computeVenuePersonaScore(good, [])).toBe(80); const badDefault = { personaPriors: { default: { alpha: -5, beta: 2 }, bad: { alpha: 0, beta: 0 } }, yelpRating: 4 } as never; expect(computeVenuePersonaScore(badDefault, ["bad"])).toBe(80); expect(computeVenuePersonaScore(badDefault, [])).toBe(80);
  });
});
