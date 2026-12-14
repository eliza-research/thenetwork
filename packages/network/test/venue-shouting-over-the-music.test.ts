import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-shouting-over-the-music", () => {
  test("venue-shouting-over-the-music", () => {
    expect(venueFeedbackOf("Shouting over the music").venueIssues).toContain("too_loud");
    expect(venueFeedbackOf("It was too loud").venueIssues).toContain("too_loud");
  });
});
