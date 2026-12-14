import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-like-lovely-company-tonight", () => {
  test("feedback-like-lovely-company-tonight", () => {
    expect(classify("Lovely company tonight").kind).toBe("feedback_like");
    expect(classify("It was great").kind).toBe("feedback_like");
  });
});
