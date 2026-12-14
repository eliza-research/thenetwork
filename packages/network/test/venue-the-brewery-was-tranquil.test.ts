import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-brewery-was-tranquil", () => {
  test("venue-the-brewery-was-tranquil", () => {
    expect(venueFeedbackOf("The brewery was tranquil").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("The patio was lovely").venueSentiment).toBe("liked");
  });
});
