import { describe, expect, test } from "vitest";
import { applyVenueFeedback } from "../src/venues.ts";
const venue = {
  status: "active",
  closureReports: 0,
  lastVerifiedAt: 0,
  personaPriors: { foodie: { alpha: 8, beta: 2 }, default: { alpha: 4, beta: 2 } },
} as never;
const feedback = {
  venueId: "v1", memberId: "m1", at: 0, outcome: "great", reportedClosed: false,
} as never;
describe("applyVenueFeedback archetype normalisation", () => {
  test("padded, duplicated and blank archetypes update one prior once", () => {
    const next = applyVenueFeedback(venue, [" foodie ", "foodie", " "], feedback, 0);
    expect(Object.keys(next.personaPriors).sort()).toEqual(["default", "foodie"]);
    expect(next.personaPriors.foodie).toEqual({ alpha: 10, beta: 2 });
    expect(next.personaPriors.default).toEqual({ alpha: 6, beta: 2 });
  });
  test("controls: a plain archetype still updates", () => {
    const next = applyVenueFeedback(venue, ["foodie"], feedback, 0);
    expect(next.personaPriors.foodie).toEqual({ alpha: 10, beta: 2 });
  });
});
