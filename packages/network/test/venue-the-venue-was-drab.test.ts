import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-venue-was-drab", () => {
  test("venue-the-venue-was-drab", () => {
    expect(venueFeedbackOf("The venue was drab").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("The patio was awful").venueSentiment).toBe("disliked");
  });
});
