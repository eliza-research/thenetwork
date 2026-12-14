import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-conservatory-was-lovely", () => {
  test("venue-the-conservatory-was-lovely", () => {
    expect(venueFeedbackOf("The conservatory was lovely").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("The patio was lovely").venueSentiment).toBe("liked");
  });
});
