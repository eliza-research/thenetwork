import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-cellar-was-awful", () => {
  test("venue-the-cellar-was-awful", () => {
    expect(venueFeedbackOf("The cellar was awful").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("The patio was awful").venueSentiment).toBe("disliked");
  });
});
