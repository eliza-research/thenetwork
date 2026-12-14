import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-like-enjoyed-meeting-you", () => {
  test("feedback-like-enjoyed-meeting-you", () => {
    expect(classify("Enjoyed meeting you").kind).toBe("feedback_like");
    expect(classify("It was great").kind).toBe("feedback_like");
  });
});
