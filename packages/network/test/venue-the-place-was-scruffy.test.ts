import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-place-was-scruffy", () => {
  test("venue-the-place-was-scruffy", () => {
    expect(venueFeedbackOf("The place was scruffy").venueSentiment).toBe("disliked");
    expect(venueFeedbackOf("The patio was awful").venueSentiment).toBe("disliked");
  });
});
