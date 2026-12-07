import { describe, expect, test } from "vitest";
import { soloConciergeRequest } from "../service/solo-concierge.ts";
import { publicPlanLocation } from "../src/classify.ts";

describe("public plan place reading", () => {
  test("a lowercase unsupported neighborhood still counts as a place mention", () => {
    const unsupported = [
      "any plans in kensington",
      "any plans in prospect lefferts gardens",
      "any plans in bensonhurst",
      "any plans in sheepshead bay",
      "any plans in elmhurst",
      "any plans in richmond hill",
      "any plans in kensington this weekend?",
      "any plans in kensington, brooklyn",
      "any plans in far rockaway",
      "any plans in city island",
      "any plans in Far Rockaway",
      "any plans in City Island",
      "any plans in Sea Gate",
      "any plans in Times Square",
      "any plans in Spring Creek",
      "any plans in Country Club",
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
      "anything happening in an hour",
      "anything fun in ten minutes",
      "anything fun at sunset",
      "anything fun at sunrise",
      "anything fun around christmas",
      "anything fun around halloween",
      "anything fun around lunchtime",
      "anything fun by myself",
      "anything fun near you",
      "anything fun in jeans",
      "anything fun in english",
      "anything fun in nature",
      "any events in tech",
      "any meetups in crypto",
    ];
    for (const sample of unmentioned) {
      expect(publicPlanLocation(sample, false, "nyc"), sample).toEqual({ mentioned: false });
    }
    expect(publicPlanLocation("any plans in williamsburg", false, "nyc")).toEqual({ area: "Williamsburg", mentioned: true });
    expect(publicPlanLocation("any plans in bed stuy", false, "nyc")).toEqual({ area: "Bed-Stuy", mentioned: true });
    expect(publicPlanLocation("any plans in Kensington", false, "nyc")).toEqual({ mentioned: true });
  });

  test("a polite direct request keeps the named place", () => {
    for (const sample of [
      "show me some fun events in Williamsburg please",
      "please show me some fun events in Williamsburg",
      "show me some fun events in Williamsburg, please",
      "show me some fun events in Williamsburg thanks",
      "thanks, show me some fun events in Williamsburg",
      "thank you, show me some fun events in Williamsburg",
    ]) {
      expect(soloConciergeRequest(sample), sample).toMatchObject({ area: "Williamsburg", mentioned: true });
    }
  });
});
