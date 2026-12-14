import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-like-such-a-lovely-night", () => {
  test("feedback-like-such-a-lovely-night", () => {
    expect(classify("Such a lovely night").kind).toBe("feedback_like");
    expect(classify("It was great").kind).toBe("feedback_like");
  });
});
