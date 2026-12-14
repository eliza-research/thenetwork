import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-stools-were-uncomfortable", () => {
  test("venue-the-stools-were-uncomfortable", () => {
    expect(venueFeedbackOf("The stools were uncomfortable").venueIssues).toContain("bad_seating");
    expect(venueFeedbackOf("There was no seating").venueIssues).toContain("bad_seating");
  });
});
