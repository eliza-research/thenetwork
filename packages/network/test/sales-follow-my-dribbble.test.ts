import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("sales-follow-my-dribbble", () => {
  test("sales-follow-my-dribbble", () => {
    expect(classify("Follow my dribbble").abuse).toContain("sales_spam");
    expect(classify("Check out my course").abuse).toContain("sales_spam");
  });
});
