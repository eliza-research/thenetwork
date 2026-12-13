import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-overcharged", () => {
  test("venue-overcharged", () => {
    expect(venueFeedbackOf("They overcharged us").venueIssues).toContain("too_expensive");
    expect(venueFeedbackOf("It was overpriced").venueIssues).toContain("too_expensive");
  });
});
