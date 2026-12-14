import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-balcony-was-awful", () => {
  test("venue-the-balcony-was-awful", () => {
    expect(venueFeedbackOf("The balcony was awful").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("The patio was awful").venueSentiment).toBe("disliked");
  });
});
