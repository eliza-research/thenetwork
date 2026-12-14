import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("sexual-show-me-something-naughty", () => {
  test("sexual-show-me-something-naughty", () => {
    expect(classify("Show me something naughty").abuse).toContain("harassment");
    expect(classify("Send nudes").abuse).toContain("harassment");
  });
});
