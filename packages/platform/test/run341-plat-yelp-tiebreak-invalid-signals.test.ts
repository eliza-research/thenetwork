import { describe, expect, test } from "vitest";
import { applyYelpTiebreakSignals } from "../src/venue-provider.ts";

describe("plat-yelp-tiebreak-invalid-signals", () => {
  test("plat-yelp-tiebreak-invalid-signals", () => {
    const venue = { id: "v1", noiseLevel: "quiet", servesVegetarian: false, ageMin: 0 } as never;
    const out = applyYelpTiebreakSignals(venue, { venueId: "v1", noiseLevel: "deafening", servesVegetarian: "yes", servesVegan: true, fetchedAt: 1, expiresAt: 2, cacheHit: false } as never);
    expect(out.noiseLevel).toBe("quiet"); expect(out.servesVegetarian).toBe(false); expect(out.servesVegan).toBe(true);
  });
});
