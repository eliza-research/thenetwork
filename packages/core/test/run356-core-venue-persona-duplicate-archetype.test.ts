import { describe, expect, test } from "vitest";
import { computeVenuePersonaScore } from "../src/venues.ts";

describe("core-venue-persona-duplicate-archetype", () => {
  test("core-venue-persona-duplicate-archetype", () => {
    { const venue = { personaPriors: { default: { alpha: 2, beta: 2 }, a: { alpha: 9, beta: 1 } } } as never; expect(computeVenuePersonaScore(venue, ["a", "a", "b"])).toBe(70); expect(computeVenuePersonaScore(venue, [" a "])).toBe(90); }
    { const venue = { personaPriors: { default: { alpha: 2, beta: 2 }, a: { alpha: 9, beta: 1 } } } as never; expect(computeVenuePersonaScore(venue, ["a", "b"])).toBe(70); }
  });
});
