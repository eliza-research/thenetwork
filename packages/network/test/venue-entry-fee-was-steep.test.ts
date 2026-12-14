import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-entry-fee-was-steep", () => {
  test("venue-entry-fee-was-steep", () => {
    expect(venueFeedbackOf("The entry fee was steep").venueIssues).toContain("too_expensive");
    expect(venueFeedbackOf("It was overpriced").venueIssues).toContain("too_expensive");
  });
});
