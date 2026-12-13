import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-elbow-to-elbow", () => {
  test("venue-elbow-to-elbow", () => {
    expect(venueFeedbackOf("It was elbow to elbow").venueIssues).toContain("too_crowded");
    expect(venueFeedbackOf("It was too crowded").venueIssues).toContain("too_crowded");
  });
});
