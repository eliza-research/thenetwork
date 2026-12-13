import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-tables-cramped", () => {
  test("venue-tables-cramped", () => {
    expect(venueFeedbackOf("The tables were cramped").venueIssues).toContain("bad_seating");
    expect(venueFeedbackOf("Uncomfortable chairs").venueIssues).toContain("bad_seating");
  });
});
