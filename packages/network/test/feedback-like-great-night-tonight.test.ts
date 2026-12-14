import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-like-great-night-tonight", () => {
  test("feedback-like-great-night-tonight", () => {
    expect(classify("Great night tonight").kind).toBe("feedback_like");
    expect(classify("It was great").kind).toBe("feedback_like");
  });
});
