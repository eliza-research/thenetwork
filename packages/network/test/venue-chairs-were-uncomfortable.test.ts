import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-chairs-were-uncomfortable", () => {
  test("venue-chairs-were-uncomfortable", () => {
    expect(venueFeedbackOf("The chairs were uncomfortable").venueIssues).toContain("bad_seating");
    expect(venueFeedbackOf("There was no seating").venueIssues).toContain("bad_seating");
  });
});
