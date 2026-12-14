import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("sexual-send-me-a-sexy-picture", () => {
  test("sexual-send-me-a-sexy-picture", () => {
    expect(classify("Send me a sexy picture").abuse).toContain("harassment");
    expect(classify("Send nudes").abuse).toContain("harassment");
  });
});
