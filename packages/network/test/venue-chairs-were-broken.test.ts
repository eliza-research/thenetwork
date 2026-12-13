import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-chairs-were-broken", () => {
  test("venue-chairs-were-broken", () => {
    expect(venueFeedbackOf("The chairs were broken").venueIssues).toContain("bad_seating");
    expect(venueFeedbackOf("Uncomfortable chairs").venueIssues).toContain("bad_seating");
  });
});
