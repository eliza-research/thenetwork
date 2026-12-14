import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-music-was-ear-splitting", () => {
  test("venue-music-was-ear-splitting", () => {
    expect(venueFeedbackOf("The music was ear-splitting").venueIssues).toContain("too_loud");
    expect(venueFeedbackOf("It was too loud").venueIssues).toContain("too_loud");
  });
});
