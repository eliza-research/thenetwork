import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-incredibly-loud", () => {
  test("venue-incredibly-loud", () => {
    expect(venueFeedbackOf("It was incredibly loud").venueIssues).toContain("too_loud");
    expect(venueFeedbackOf("It was too loud").venueIssues).toContain("too_loud");
  });
});
