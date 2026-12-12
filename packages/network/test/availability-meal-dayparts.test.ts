import { describe, expect, it } from "vitest";
import { classify, extractCofounderDetails, availabilityTags, venueFeedbackOf, consentOf, extractProfile, feedbackOf } from "../src/classify.ts";

describe("meal dayparts in availability", () => {
  it("maps breakfast/brunch to morning and dinner to evening like lunch to afternoon", () => {
    expect(availabilityTags("free Saturday breakfast")).toEqual(["morning:Sat"]);
    expect(availabilityTags("free Saturday brunch")).toEqual(["morning:Sat"]);
    expect(availabilityTags("free Saturday dinner")).toEqual(["evening:Sat"]);
    expect(availabilityTags("free Saturday lunch")).toEqual(["afternoon:Sat"]);
  });
});
