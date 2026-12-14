import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-like-lovely-evening-tonight", () => {
  test("feedback-like-lovely-evening-tonight", () => {
    expect(classify("Lovely evening tonight").kind).toBe("feedback_like");
    expect(classify("It was great").kind).toBe("feedback_like");
  });
});
