import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-queue-was-endless", () => {
  test("venue-queue-was-endless", () => {
    expect(venueFeedbackOf("The queue was endless").venueIssues).toContain("too_crowded");
    expect(venueFeedbackOf("It was too crowded").venueIssues).toContain("too_crowded");
  });
});
