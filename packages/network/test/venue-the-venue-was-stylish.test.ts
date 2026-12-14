import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-venue-was-stylish", () => {
  test("venue-the-venue-was-stylish", () => {
    expect(venueFeedbackOf("The venue was stylish").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("The patio was lovely").venueSentiment).toBe("liked");
  });
});
