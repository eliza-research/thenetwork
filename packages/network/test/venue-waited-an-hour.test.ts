import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-waited-an-hour", () => {
  test("venue-waited-an-hour", () => {
    expect(venueFeedbackOf("We waited an hour for a table").venueIssues).toContain("too_crowded");
    expect(venueFeedbackOf("It was packed").venueIssues).toContain("too_crowded");
  });
});
