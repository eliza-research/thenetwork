import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-like-enjoyed-every-minute", () => {
  test("feedback-like-enjoyed-every-minute", () => {
    expect(classify("Enjoyed every minute").kind).toBe("feedback_like");
    expect(classify("It was great").kind).toBe("feedback_like");
  });
});
