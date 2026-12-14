import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-bar-was-cosy", () => {
  test("venue-the-bar-was-cosy", () => {
    expect(venueFeedbackOf("The bar was cosy").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("The patio was lovely").venueSentiment).toBe("liked");
  });
});
