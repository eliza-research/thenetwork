import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-vibe-was-sterile", () => {
  test("venue-the-vibe-was-sterile", () => {
    expect(venueFeedbackOf("The vibe was sterile").venueIssues).toContain("wrong_vibe");
    expect(venueFeedbackOf("It was dead in there").venueIssues).toContain("wrong_vibe");
  });
});
