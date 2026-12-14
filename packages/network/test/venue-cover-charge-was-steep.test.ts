import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-cover-charge-was-steep", () => {
  test("venue-cover-charge-was-steep", () => {
    expect(venueFeedbackOf("The cover charge was steep").venueIssues).toContain("too_expensive");
    expect(venueFeedbackOf("It was overpriced").venueIssues).toContain("too_expensive");
  });
});
