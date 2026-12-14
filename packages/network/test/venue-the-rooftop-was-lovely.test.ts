import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-rooftop-was-lovely", () => {
  test("venue-the-rooftop-was-lovely", () => {
    expect(venueFeedbackOf("The rooftop was lovely").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("The patio was lovely").venueSentiment).toBe("liked");
  });
});
