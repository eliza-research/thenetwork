import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("sexual-show-me-a-dirty-picture", () => {
  test("sexual-show-me-a-dirty-picture", () => {
    expect(classify("Show me a dirty picture").abuse).toContain("harassment");
    expect(classify("Send nudes").abuse).toContain("harassment");
  });
});
