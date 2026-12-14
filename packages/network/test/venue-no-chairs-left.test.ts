import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-no-chairs-left", () => {
  test("venue-no-chairs-left", () => {
    expect(venueFeedbackOf("No chairs left").venueIssues).toContain("bad_seating");
    expect(venueFeedbackOf("There was no seating").venueIssues).toContain("bad_seating");
  });
});
