import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-music-drowned-conversation", () => {
  test("venue-the-music-drowned-conversation", () => {
    expect(venueFeedbackOf("The music drowned conversation").venueIssues).toContain("too_loud");
    expect(venueFeedbackOf("It was too loud").venueIssues).toContain("too_loud");
  });
});
