import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-restaurant-was-delightful", () => {
  test("venue-the-restaurant-was-delightful", () => {
    expect(venueFeedbackOf("The restaurant was delightful").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("The patio was lovely").venueSentiment).toBe("liked");
  });
});
