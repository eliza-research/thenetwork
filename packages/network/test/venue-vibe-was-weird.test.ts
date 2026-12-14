import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-vibe-was-weird", () => {
  test("venue-vibe-was-weird", () => {
    expect(venueFeedbackOf("The vibe was weird").venueIssues).toContain("wrong_vibe");
    expect(venueFeedbackOf("It was dead in there").venueIssues).toContain("wrong_vibe");
  });
});
