import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-wait-was-forever", () => {
  test("venue-wait-was-forever", () => {
    expect(venueFeedbackOf("The wait was forever").venueIssues).toContain("too_crowded");
    expect(venueFeedbackOf("It was too crowded").venueIssues).toContain("too_crowded");
  });
});
