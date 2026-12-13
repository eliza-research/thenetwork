import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-felt-sketchy", () => {
  test("venue-felt-sketchy", () => {
    expect(venueFeedbackOf("The place felt sketchy").venueIssues).toContain("wrong_vibe");
    expect(venueFeedbackOf("Wrong vibe").venueIssues).toContain("wrong_vibe");
  });
});
