import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-orangery-was-lovely", () => {
  test("venue-the-orangery-was-lovely", () => {
    expect(venueFeedbackOf("The orangery was lovely").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("The patio was lovely").venueSentiment).toBe("liked");
  });
});
