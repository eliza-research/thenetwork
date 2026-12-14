import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-seats-were-all-taken", () => {
  test("venue-the-seats-were-all-taken", () => {
    expect(venueFeedbackOf("The seats were all taken").venueIssues).toContain("bad_seating");
    expect(venueFeedbackOf("There was no seating").venueIssues).toContain("bad_seating");
  });
});
