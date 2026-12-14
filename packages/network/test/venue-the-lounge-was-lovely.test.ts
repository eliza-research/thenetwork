import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-lounge-was-lovely", () => {
  test("venue-the-lounge-was-lovely", () => {
    expect(venueFeedbackOf("The lounge was lovely").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("The patio was lovely").venueSentiment).toBe("liked");
  });
});
