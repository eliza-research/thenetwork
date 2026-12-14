import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-bass-was-overwhelming", () => {
  test("venue-the-bass-was-overwhelming", () => {
    expect(venueFeedbackOf("The bass was overwhelming").venueIssues).toContain("too_loud");
    expect(venueFeedbackOf("It was too loud").venueIssues).toContain("too_loud");
  });
});
