import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-venue-was-enchanting", () => {
  test("venue-the-venue-was-enchanting", () => {
    expect(venueFeedbackOf("The venue was enchanting").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("The patio was lovely").venueSentiment).toBe("liked");
  });
});
