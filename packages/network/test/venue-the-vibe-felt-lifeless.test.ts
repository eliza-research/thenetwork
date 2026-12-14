import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-vibe-felt-lifeless", () => {
  test("venue-the-vibe-felt-lifeless", () => {
    expect(venueFeedbackOf("The vibe felt lifeless").venueIssues).toContain("wrong_vibe");
    expect(venueFeedbackOf("It was dead in there").venueIssues).toContain("wrong_vibe");
  });
});
