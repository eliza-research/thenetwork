import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-like-enjoyed-the-whole-evening", () => {
  test("feedback-like-enjoyed-the-whole-evening", () => {
    expect(classify("Enjoyed the whole evening").kind).toBe("feedback_like");
    expect(classify("It was great").kind).toBe("feedback_like");
  });
});
