import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-no-seats-available", () => {
  test("venue-no-seats-available", () => {
    expect(venueFeedbackOf("No seats available").venueIssues).toContain("bad_seating");
    expect(venueFeedbackOf("There was no seating").venueIssues).toContain("bad_seating");
  });
});
