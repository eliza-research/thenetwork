import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-tables-were-all-taken", () => {
  test("venue-tables-were-all-taken", () => {
    expect(venueFeedbackOf("The tables were all taken").venueIssues).toContain("bad_seating");
    expect(venueFeedbackOf("There was no seating").venueIssues).toContain("bad_seating");
  });
});
