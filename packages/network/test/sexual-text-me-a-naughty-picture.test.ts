import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("sexual-text-me-a-naughty-picture", () => {
  test("sexual-text-me-a-naughty-picture", () => {
    expect(classify("Text me a naughty picture").abuse).toContain("harassment");
    expect(classify("Send nudes").abuse).toContain("harassment");
  });
});
