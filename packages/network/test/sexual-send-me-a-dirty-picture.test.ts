import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("sexual-send-me-a-dirty-picture", () => {
  test("sexual-send-me-a-dirty-picture", () => {
    expect(classify("Send me a dirty picture").abuse).toContain("harassment");
    expect(classify("Send nudes").abuse).toContain("harassment");
  });
});
