import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("sales-check-out-my-bandcamp", () => {
  test("sales-check-out-my-bandcamp", () => {
    expect(classify("Check out my bandcamp").abuse).toContain("sales_spam");
    expect(classify("Check out my course").abuse).toContain("sales_spam");
  });
});
