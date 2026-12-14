import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-noise-was-overwhelming", () => {
  test("venue-noise-was-overwhelming", () => {
    expect(venueFeedbackOf("The noise was overwhelming").venueIssues).toContain("too_loud");
    expect(venueFeedbackOf("It was too loud").venueIssues).toContain("too_loud");
  });
});
