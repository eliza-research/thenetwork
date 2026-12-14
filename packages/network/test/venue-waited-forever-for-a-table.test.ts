import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-waited-forever-for-a-table", () => {
  test("venue-waited-forever-for-a-table", () => {
    expect(venueFeedbackOf("Waited forever for a table").venueIssues).toContain("too_crowded");
    expect(venueFeedbackOf("It was too crowded").venueIssues).toContain("too_crowded");
  });
});
