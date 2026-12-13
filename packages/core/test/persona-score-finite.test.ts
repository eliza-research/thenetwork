import { describe, expect, test } from "vitest";
import { computeVenuePersonaScore } from "../src/venues.ts";

describe("computeVenuePersonaScore finite priors", () => {
  test("corrupt priors/rating fall back to a score in 0..100", () => {
    const nanPrior = { personaPriors: { default: { alpha: Number.NaN, beta: 2 } }, yelpRating: Number.NaN } as never;
    const negPrior = { personaPriors: { x: { alpha: -5, beta: 1 } }, yelpRating: 4 } as never;
    const good = { personaPriors: { default: { alpha: 8, beta: 2 } } } as never;
    expect(computeVenuePersonaScore(nanPrior, [])).toBeGreaterThanOrEqual(0);
    expect(computeVenuePersonaScore(nanPrior, [])).toBeLessThanOrEqual(100);
    expect(computeVenuePersonaScore(negPrior, ["x"])).toBeLessThanOrEqual(100);
    expect(computeVenuePersonaScore(good, [])).toBe(80);
  });
});
