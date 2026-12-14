import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-bakery-was-lovely", () => {
  test("venue-the-bakery-was-lovely", () => {
    expect(venueFeedbackOf("The bakery was lovely").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("The patio was lovely").venueSentiment).toBe("liked");
  });
});
