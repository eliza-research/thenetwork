import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-cover-charge-was-pricey", () => {
  test("venue-the-cover-charge-was-pricey", () => {
    expect(venueFeedbackOf("The cover charge was pricey").venueIssues).toContain("too_expensive");
    expect(venueFeedbackOf("It was overpriced").venueIssues).toContain("too_expensive");
  });
});
