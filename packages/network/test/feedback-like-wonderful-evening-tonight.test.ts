import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-like-wonderful-evening-tonight", () => {
  test("feedback-like-wonderful-evening-tonight", () => {
    expect(classify("Wonderful evening tonight").kind).toBe("feedback_like");
    expect(classify("It was great").kind).toBe("feedback_like");
  });
});
