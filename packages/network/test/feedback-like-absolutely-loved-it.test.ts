import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-like-absolutely-loved-it", () => {
  test("feedback-like-absolutely-loved-it", () => {
    expect(classify("Absolutely loved it").kind).toBe("feedback_like");
    expect(classify("It was great").kind).toBe("feedback_like");
  });
});
