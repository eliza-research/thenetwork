import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-like-such-a-wonderful-evening", () => {
  test("feedback-like-such-a-wonderful-evening", () => {
    expect(classify("Such a wonderful evening").kind).toBe("feedback_like");
    expect(classify("It was great").kind).toBe("feedback_like");
  });
});
