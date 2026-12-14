import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-like-wonderful-company-tonight", () => {
  test("feedback-like-wonderful-company-tonight", () => {
    expect(classify("Wonderful company tonight").kind).toBe("feedback_like");
    expect(classify("It was great").kind).toBe("feedback_like");
  });
});
