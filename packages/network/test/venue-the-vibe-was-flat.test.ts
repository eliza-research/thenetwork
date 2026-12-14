import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-vibe-was-flat", () => {
  test("venue-the-vibe-was-flat", () => {
    expect(venueFeedbackOf("The vibe was flat").venueIssues).toContain("wrong_vibe");
    expect(venueFeedbackOf("It was dead in there").venueIssues).toContain("wrong_vibe");
  });
});
