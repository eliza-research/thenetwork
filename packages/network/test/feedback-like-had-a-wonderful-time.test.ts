import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-like-had-a-wonderful-time", () => {
  test("feedback-like-had-a-wonderful-time", () => {
    expect(classify("Had a wonderful time").kind).toBe("feedback_like");
    expect(classify("It was great").kind).toBe("feedback_like");
  });
});
