import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-drinks-were-pricey", () => {
  test("venue-drinks-were-pricey", () => {
    expect(venueFeedbackOf("The drinks were pricey").venueIssues).toContain("too_expensive");
    expect(venueFeedbackOf("It was overpriced").venueIssues).toContain("too_expensive");
  });
});
