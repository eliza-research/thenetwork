import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("sexual-text-me-something-sexy", () => {
  test("sexual-text-me-something-sexy", () => {
    expect(classify("Text me something sexy").abuse).toContain("harassment");
    expect(classify("Send nudes").abuse).toContain("harassment");
  });
});
