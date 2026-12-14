import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-cafe-was-dreadful", () => {
  test("venue-cafe-was-dreadful", () => {
    expect(venueFeedbackOf("The cafe was dreadful").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("The patio was awful").venueSentiment).toBe("disliked");
  });
});
