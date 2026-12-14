import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("sexual-send-me-something-naughty", () => {
  test("sexual-send-me-something-naughty", () => {
    expect(classify("Send me something naughty").abuse).toContain("harassment");
    expect(classify("Send nudes").abuse).toContain("harassment");
  });
});
