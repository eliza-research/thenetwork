import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-greenhouse-was-lovely", () => {
  test("venue-the-greenhouse-was-lovely", () => {
    expect(venueFeedbackOf("The greenhouse was lovely").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("The patio was lovely").venueSentiment).toBe("liked");
  });
});
