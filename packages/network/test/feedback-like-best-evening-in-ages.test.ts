import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-like-best-evening-in-ages", () => {
  test("feedback-like-best-evening-in-ages", () => {
    expect(classify("Best evening in ages").kind).toBe("feedback_like");
    expect(classify("It was great").kind).toBe("feedback_like");
  });
});
