import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-drinks-were-extortionate", () => {
  test("venue-the-drinks-were-extortionate", () => {
    expect(venueFeedbackOf("The drinks were extortionate").venueIssues).toContain("too_expensive");
    expect(venueFeedbackOf("It was overpriced").venueIssues).toContain("too_expensive");
  });
});
