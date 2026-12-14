import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-cafe-was-inviting", () => {
  test("venue-the-cafe-was-inviting", () => {
    expect(venueFeedbackOf("The cafe was inviting").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("The patio was lovely").venueSentiment).toBe("liked");
  });
});
