import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-like-loved-meeting-you", () => {
  test("feedback-like-loved-meeting-you", () => {
    expect(classify("Loved meeting you").kind).toBe("feedback_like");
    expect(classify("It was great").kind).toBe("feedback_like");
  });
});
