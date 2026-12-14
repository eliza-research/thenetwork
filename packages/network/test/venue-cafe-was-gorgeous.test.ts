import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-cafe-was-gorgeous", () => {
  test("venue-cafe-was-gorgeous", () => {
    expect(venueFeedbackOf("The cafe was gorgeous").venueSentiment).toBe("liked");
    expect(venueFeedbackOf("The patio was lovely").venueSentiment).toBe("liked");
  });
});
