import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-snug-was-gorgeous", () => {
  test("venue-the-snug-was-gorgeous", () => {
    expect(venueFeedbackOf("The snug was gorgeous").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("The patio was lovely").venueSentiment).toBe("liked");
  });
});
