import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-tickets-were-pricey", () => {
  test("venue-tickets-were-pricey", () => {
    expect(venueFeedbackOf("The tickets were pricey").venueIssues).toContain("too_expensive");
    expect(venueFeedbackOf("It was overpriced").venueIssues).toContain("too_expensive");
  });
});
