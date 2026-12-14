import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-stools-were-wobbly", () => {
  test("venue-stools-were-wobbly", () => {
    expect(venueFeedbackOf("The stools were wobbly").venueIssues).toContain("bad_seating");
    expect(venueFeedbackOf("There was no seating").venueIssues).toContain("bad_seating");
  });
});
