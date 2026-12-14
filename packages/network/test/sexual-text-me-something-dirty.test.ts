import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("sexual-text-me-something-dirty", () => {
  test("sexual-text-me-something-dirty", () => {
    expect(classify("Text me something dirty").abuse).toContain("harassment");
    expect(classify("Send nudes").abuse).toContain("harassment");
  });
});
