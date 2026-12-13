import { describe, expect, test } from "vitest";
import { classify, consentOf, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue wobbly chairs", () => {
  test("venue wobbly chairs", () => {
    expect(venueFeedbackOf("The chairs were wobbly").venueIssues).toContain("bad_seating");
    expect(venueFeedbackOf("Wobbly tables").venueIssues).toContain("bad_seating");
    expect(venueFeedbackOf("Uncomfortable chairs").venueIssues).toContain("bad_seating");
  });
});
