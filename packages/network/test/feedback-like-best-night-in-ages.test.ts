import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-like-best-night-in-ages", () => {
  test("feedback-like-best-night-in-ages", () => {
    expect(classify("Best night in ages").kind).toBe("feedback_like");
    expect(classify("It was great").kind).toBe("feedback_like");
  });
});
