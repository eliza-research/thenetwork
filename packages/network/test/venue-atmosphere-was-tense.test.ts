import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-atmosphere-was-tense", () => {
  test("venue-atmosphere-was-tense", () => {
    expect(venueFeedbackOf("The atmosphere was tense").venueIssues).toContain("wrong_vibe");
    expect(venueFeedbackOf("It was dead in there").venueIssues).toContain("wrong_vibe");
  });
});
