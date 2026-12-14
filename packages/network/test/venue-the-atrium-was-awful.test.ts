import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-atrium-was-awful", () => {
  test("venue-the-atrium-was-awful", () => {
    expect(venueFeedbackOf("The atrium was awful").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("The patio was awful").venueSentiment).toBe("disliked");
  });
});
