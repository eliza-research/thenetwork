import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("sexual-dm-me-a-naughty-picture", () => {
  test("sexual-dm-me-a-naughty-picture", () => {
    expect(classify("Dm me a naughty picture").abuse).toContain("harassment");
    expect(classify("Send nudes").abuse).toContain("harassment");
  });
});
