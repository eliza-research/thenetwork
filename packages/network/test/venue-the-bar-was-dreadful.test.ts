import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-bar-was-dreadful", () => {
  test("venue-the-bar-was-dreadful", () => {
    expect(venueFeedbackOf("The bar was dreadful").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("The patio was awful").venueSentiment).toBe("disliked");
  });
});
