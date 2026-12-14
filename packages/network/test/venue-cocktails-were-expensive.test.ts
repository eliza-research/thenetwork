import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-cocktails-were-expensive", () => {
  test("venue-cocktails-were-expensive", () => {
    expect(venueFeedbackOf("The cocktails were expensive").venueIssues).toContain("too_expensive");
    expect(venueFeedbackOf("It was overpriced").venueIssues).toContain("too_expensive");
  });
});
