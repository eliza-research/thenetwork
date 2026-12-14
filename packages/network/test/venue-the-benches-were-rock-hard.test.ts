import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-benches-were-rock-hard", () => {
  test("venue-the-benches-were-rock-hard", () => {
    expect(venueFeedbackOf("The benches were rock hard").venueIssues).toContain("bad_seating");
    expect(venueFeedbackOf("There was no seating").venueIssues).toContain("bad_seating");
  });
});
