import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-music-ruined-the-mood", () => {
  test("venue-the-music-ruined-the-mood", () => {
    expect(venueFeedbackOf("The music ruined the mood").venueIssues).toContain("wrong_vibe");
    expect(venueFeedbackOf("It was dead in there").venueIssues).toContain("wrong_vibe");
  });
});
