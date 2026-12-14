import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-crowd-was-rowdy", () => {
  test("venue-crowd-was-rowdy", () => {
    expect(venueFeedbackOf("The crowd was rowdy").venueIssues).toContain("wrong_vibe");
    expect(venueFeedbackOf("It was dead in there").venueIssues).toContain("wrong_vibe");
  });
});
