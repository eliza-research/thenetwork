import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-patio-was-enchanting", () => {
  test("venue-the-patio-was-enchanting", () => {
    expect(venueFeedbackOf("The patio was enchanting").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("The patio was lovely").venueSentiment).toBe("liked");
  });
});
