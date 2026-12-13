import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-minimum-spend", () => {
  test("venue-minimum-spend", () => {
    expect(venueFeedbackOf("There was a minimum spend").venueIssues).toContain("too_expensive");
    expect(venueFeedbackOf("It was overpriced").venueIssues).toContain("too_expensive");
  });
});
