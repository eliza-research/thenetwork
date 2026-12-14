import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("sexual-show-me-something-sexy", () => {
  test("sexual-show-me-something-sexy", () => {
    expect(classify("Show me something sexy").abuse).toContain("harassment");
    expect(classify("Send nudes").abuse).toContain("harassment");
  });
});
