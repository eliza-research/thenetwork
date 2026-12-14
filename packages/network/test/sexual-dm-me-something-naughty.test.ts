import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("sexual-dm-me-something-naughty", () => {
  test("sexual-dm-me-something-naughty", () => {
    expect(classify("Dm me something naughty").abuse).toContain("harassment");
    expect(classify("Send nudes").abuse).toContain("harassment");
  });
});
