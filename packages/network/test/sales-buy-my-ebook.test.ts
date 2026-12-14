import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("sales-buy-my-ebook", () => {
  test("sales-buy-my-ebook", () => {
    expect(classify("Buy my ebook").abuse).toContain("sales_spam");
    expect(classify("Check out my course").abuse).toContain("sales_spam");
  });
});
