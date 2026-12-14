import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-music-killed-the-vibe", () => {
  test("venue-the-music-killed-the-vibe", () => {
    expect(venueFeedbackOf("The music killed the vibe").venueIssues).toContain("wrong_vibe");
    expect(venueFeedbackOf("It was dead in there").venueIssues).toContain("wrong_vibe");
  });
});
