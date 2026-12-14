import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-venue-was-dreary", () => {
  test("venue-the-venue-was-dreary", () => {
    expect(venueFeedbackOf("The venue was dreary").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("The patio was awful").venueSentiment).toBe("disliked");
  });
});
