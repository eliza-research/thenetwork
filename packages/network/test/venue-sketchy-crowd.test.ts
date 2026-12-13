import { describe, expect, test } from "vitest";
import { classify, consentOf, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue sketchy crowd", () => {
  test("venue sketchy crowd", () => {
    expect(venueFeedbackOf("A sketchy crowd").venueIssues).toContain("wrong_vibe");
    expect(venueFeedbackOf("Wrong vibe").venueIssues).toContain("wrong_vibe");
  });
});
