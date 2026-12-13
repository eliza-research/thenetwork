import { describe, expect, test } from "vitest";
import { classify, consentOf, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue wall to wall", () => {
  test("venue wall to wall", () => {
    expect(venueFeedbackOf("It was wall to wall people").venueIssues).toContain("too_crowded");
    expect(venueFeedbackOf("Nowhere to stand").venueIssues).toContain("too_crowded");
    expect(venueFeedbackOf("It was packed").venueIssues).toContain("too_crowded");
  });
});
