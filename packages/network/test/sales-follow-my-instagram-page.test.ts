import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("sales-follow-my-instagram-page", () => {
  test("sales-follow-my-instagram-page", () => {
    expect(classify("Follow my instagram page").abuse).toContain("sales_spam");
    expect(classify("Check out my course").abuse).toContain("sales_spam");
  });
});
