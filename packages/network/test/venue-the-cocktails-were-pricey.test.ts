import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-cocktails-were-pricey", () => {
  test("venue-the-cocktails-were-pricey", () => {
    expect(venueFeedbackOf("The cocktails were pricey").venueIssues).toContain("too_expensive");
    expect(venueFeedbackOf("It was overpriced").venueIssues).toContain("too_expensive");
  });
});
