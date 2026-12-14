import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-atmosphere-was-sterile", () => {
  test("venue-atmosphere-was-sterile", () => {
    expect(venueFeedbackOf("The atmosphere was sterile").venueIssues).toContain("wrong_vibe");
    expect(venueFeedbackOf("It was dead in there").venueIssues).toContain("wrong_vibe");
  });
});
