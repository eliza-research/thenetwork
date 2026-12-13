import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-smelled-awful", () => {
  test("venue-smelled-awful", () => {
    expect(venueFeedbackOf("The place smelled awful").venueIssues).toContain("wrong_vibe");
    expect(venueFeedbackOf("Wrong vibe").venueIssues).toContain("wrong_vibe");
  });
});
