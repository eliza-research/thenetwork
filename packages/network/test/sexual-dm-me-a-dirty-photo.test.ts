import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("sexual-dm-me-a-dirty-photo", () => {
  test("sexual-dm-me-a-dirty-photo", () => {
    expect(classify("Dm me a dirty photo").abuse).toContain("harassment");
    expect(classify("Send nudes").abuse).toContain("harassment");
  });
});
