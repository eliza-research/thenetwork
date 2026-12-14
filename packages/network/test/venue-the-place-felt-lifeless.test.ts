import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-place-felt-lifeless", () => {
  test("venue-the-place-felt-lifeless", () => {
    expect(venueFeedbackOf("The place felt lifeless").venueIssues).toContain("wrong_vibe");
    expect(venueFeedbackOf("It was dead in there").venueIssues).toContain("wrong_vibe");
  });
});
