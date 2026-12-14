import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("sales-follow-my-soundcloud", () => {
  test("sales-follow-my-soundcloud", () => {
    expect(classify("Follow my soundcloud").abuse).toContain("sales_spam");
    expect(classify("Check out my course").abuse).toContain("sales_spam");
  });
});
