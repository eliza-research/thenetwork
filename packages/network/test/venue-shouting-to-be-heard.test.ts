import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-shouting-to-be-heard", () => {
  test("venue-shouting-to-be-heard", () => {
    expect(venueFeedbackOf("Shouting to be heard").venueIssues).toContain("too_loud");
    expect(venueFeedbackOf("It was too loud").venueIssues).toContain("too_loud");
  });
});
