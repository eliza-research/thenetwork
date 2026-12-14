import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-music-killed-the-mood", () => {
  test("venue-music-killed-the-mood", () => {
    expect(venueFeedbackOf("The music killed the mood").venueIssues).toContain("wrong_vibe");
    expect(venueFeedbackOf("It was dead in there").venueIssues).toContain("wrong_vibe");
  });
});
