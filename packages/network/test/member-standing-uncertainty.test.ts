// spec/memberStanding.md, "Story: Treat a new member with wide uncertainty"
import { describe, expect, test } from "vitest";
import { standingUncertaintyCeiling } from "../../core/src/generated/matchLane.ts";
import {
  lawRatingUncertaintyBounded,
  lawRatingUncertaintyGrowsWithSpread,
  lawRatingUncertaintyShrinksWithPhotos,
  lawReviewedPropertyHasFloorUncertainty,
  lawUncertaintyBounded,
  lawUncertaintyShrinks,
  ratingUncertainty,
  standingUncertainty,
  standingUncertaintyFloor,
  standingUncertaintyFor,
} from "../../core/src/generated/memberStanding.ts";

describe("memberStanding uncertainty for new members, photo ratings, and staff-reviewed offers", () => {
  test("starts at the ceiling with no reviewed facts and narrows monotonically to the floor", () => {
    expect(standingUncertainty(0)).toBe(standingUncertaintyCeiling);
    expect(standingUncertainty(-3)).toBe(standingUncertaintyCeiling);
    let prev = standingUncertainty(0);
    for (let count = 1; count <= 12; count++) {
      const curr = standingUncertainty(count);
      expect(curr).toBeLessThanOrEqual(prev);
      expect(curr).toBeGreaterThanOrEqual(standingUncertaintyFloor);
      expect(lawUncertaintyBounded(count)).toBe(true);
      expect(lawUncertaintyShrinks(count)).toBe(true);
      prev = curr;
    }
    expect(standingUncertainty(9)).toBe(standingUncertaintyFloor);
  });

  test("photo rating uncertainty stays widest below 2 photos, shrinks with photos, and widens with disagreement", () => {
    expect(ratingUncertainty(0, 50, 50)).toBe(standingUncertaintyCeiling);
    expect(ratingUncertainty(1, 50, 50)).toBe(standingUncertaintyCeiling);
    const tight2 = ratingUncertainty(2, 60, 62);
    const tight5 = ratingUncertainty(5, 60, 62);
    const wide5 = ratingUncertainty(5, 40, 80);
    expect(tight5).toBeLessThan(tight2);
    expect(wide5).toBeGreaterThan(tight5);
    expect(lawRatingUncertaintyBounded(5, 40, 80)).toBe(true);
    expect(lawRatingUncertaintyShrinksWithPhotos(2, 60, 62)).toBe(true);
    expect(lawRatingUncertaintyGrowsWithSpread(5, 50, 60, 75, 35)).toBe(true);
  });

  test("staff-reviewed offer property always gets the floor uncertainty", () => {
    expect(standingUncertaintyFor(0, true)).toBe(standingUncertaintyFloor);
    expect(standingUncertaintyFor(0, false)).toBe(standingUncertaintyCeiling);
    expect(lawReviewedPropertyHasFloorUncertainty(0, false)).toBe(true);
    expect(lawReviewedPropertyHasFloorUncertainty(4, true)).toBe(true);
  });
});
