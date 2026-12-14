import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-cafe-terrace-was-lovely", () => {
  test("venue-the-cafe-terrace-was-lovely", () => {
    expect(venueFeedbackOf("The cafe terrace was lovely").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("The patio was lovely").venueSentiment).toBe("liked");
  });
});
