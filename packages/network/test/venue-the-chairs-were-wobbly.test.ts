import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-chairs-were-wobbly", () => {
  test("venue-the-chairs-were-wobbly", () => {
    expect(venueFeedbackOf("The chairs were wobbly").venueIssues).toContain("bad_seating");
    expect(venueFeedbackOf("There was no seating").venueIssues).toContain("bad_seating");
  });
});
