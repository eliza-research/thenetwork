import { describe, expect, test } from "vitest";
import { publicPlanLocation } from "../src/classify.ts";

// spec/plansLocation.md: an unsupported place asks for a neighborhood; place
// reading does not depend on letter case.
describe("public plan place reading", () => {
  test("a lowercase unsupported neighborhood still counts as a place mention", () => {
    const unsupported = [
      "any plans in kensington",
      "any plans in prospect lefferts gardens",
      "any plans in bensonhurst",
      "any plans in sheepshead bay",
      "any plans in elmhurst",
      "any plans in richmond hill",
    ];
    for (const sample of unsupported) {
      expect(publicPlanLocation(sample, false, "nyc"), sample).toEqual({ mentioned: true });
    }
  });

  test("time phrases, idioms and known areas keep their reading", () => {
    const unmentioned = [
      "any plans in the morning",
      "anything fun at 7",
      "anything fun by Friday",
      "anything fun in a week",
      "anything fun with Ana",
      "anything fun in town",
      "anything fun near me",
      "anything fun at home",
      "anything fun in the city",
      "anything fun at the movies",
      "anything fun in the rain",
      "anything fun not in Williamsburg",
    ];
    for (const sample of unmentioned) {
      expect(publicPlanLocation(sample, false, "nyc"), sample).toEqual({ mentioned: false });
    }
    expect(publicPlanLocation("any plans in williamsburg", false, "nyc")).toEqual({ area: "Williamsburg", mentioned: true });
    expect(publicPlanLocation("any plans in bed stuy", false, "nyc")).toEqual({ area: "Bed-Stuy", mentioned: true });
    expect(publicPlanLocation("any plans in Kensington", false, "nyc")).toEqual({ mentioned: true });
  });
});
