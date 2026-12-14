import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-benches-were-uncomfortable", () => {
  test("venue-benches-were-uncomfortable", () => {
    expect(venueFeedbackOf("The benches were uncomfortable").venueIssues).toContain("bad_seating");
    expect(venueFeedbackOf("There was no seating").venueIssues).toContain("bad_seating");
  });
});
