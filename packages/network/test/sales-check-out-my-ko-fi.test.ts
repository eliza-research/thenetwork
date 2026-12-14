import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("sales-check-out-my-ko-fi", () => {
  test("sales-check-out-my-ko-fi", () => {
    expect(classify("Check out my ko-fi").abuse).toContain("sales_spam");
    expect(classify("Check out my course").abuse).toContain("sales_spam");
  });
});
