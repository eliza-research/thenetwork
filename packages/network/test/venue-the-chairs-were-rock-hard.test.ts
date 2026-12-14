import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-chairs-were-rock-hard", () => {
  test("venue-the-chairs-were-rock-hard", () => {
    expect(venueFeedbackOf("The chairs were rock hard").venueIssues).toContain("bad_seating");
    expect(venueFeedbackOf("There was no seating").venueIssues).toContain("bad_seating");
  });
});
