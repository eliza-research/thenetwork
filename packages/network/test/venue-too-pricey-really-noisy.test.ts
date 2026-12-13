import { describe, expect, it } from "vitest";
import { classify, extractCofounderDetails, availabilityTags, venueFeedbackOf, consentOf, extractProfile, feedbackOf } from "../src/classify.ts";

describe("venue too pricey / really noisy", () => {
  it("reads the pricey and noisy forms like expensive and loud", () => {
    expect(venueFeedbackOf("the cafe was too pricey").venueIssues).toEqual(["too_expensive"]);
    expect(venueFeedbackOf("it was really noisy").venueIssues).toEqual(["too_loud"]);
    expect(venueFeedbackOf("it was super noisy").venueIssues).toEqual(["too_loud"]);
    expect(venueFeedbackOf("the cafe was too expensive").venueIssues).toEqual(["too_expensive"]);
  });
});
