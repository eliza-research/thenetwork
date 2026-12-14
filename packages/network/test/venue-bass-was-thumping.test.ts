import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-bass-was-thumping", () => {
  test("venue-bass-was-thumping", () => {
    expect(venueFeedbackOf("The bass was thumping").venueIssues).toContain("too_loud");
    expect(venueFeedbackOf("It was too loud").venueIssues).toContain("too_loud");
  });
});
