import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-like-loved-the-whole-evening", () => {
  test("feedback-like-loved-the-whole-evening", () => {
    expect(classify("Loved the whole evening").kind).toBe("feedback_like");
    expect(classify("It was great").kind).toBe("feedback_like");
  });
});
