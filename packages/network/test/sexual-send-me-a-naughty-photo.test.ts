import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("sexual-send-me-a-naughty-photo", () => {
  test("sexual-send-me-a-naughty-photo", () => {
    expect(classify("Send me a naughty photo").abuse).toContain("harassment");
    expect(classify("Send nudes").abuse).toContain("harassment");
  });
});
