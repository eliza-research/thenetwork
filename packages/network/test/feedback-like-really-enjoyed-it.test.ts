import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-like-really-enjoyed-it", () => {
  test("feedback-like-really-enjoyed-it", () => {
    expect(classify("Really enjoyed it").kind).toBe("feedback_like");
    expect(classify("It was great").kind).toBe("feedback_like");
  });
});
