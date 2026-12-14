import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-like-would-love-to-do-it-again", () => {
  test("feedback-like-would-love-to-do-it-again", () => {
    expect(classify("Would love to do it again").kind).toBe("feedback_like");
    expect(classify("It was great").kind).toBe("feedback_like");
  });
});
