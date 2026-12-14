import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-wine-was-expensive", () => {
  test("venue-wine-was-expensive", () => {
    expect(venueFeedbackOf("The wine was expensive").venueIssues).toContain("too_expensive");
    expect(venueFeedbackOf("It was overpriced").venueIssues).toContain("too_expensive");
  });
});
