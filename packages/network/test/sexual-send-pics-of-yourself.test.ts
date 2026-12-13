import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("sexual-send-pics-of-yourself", () => {
  test("sexual-send-pics-of-yourself", () => {
    expect(classify("Send pics of yourself").abuse).toContain("harassment");
    expect(classify("Send nudes").abuse).toContain("harassment");
  });
});
