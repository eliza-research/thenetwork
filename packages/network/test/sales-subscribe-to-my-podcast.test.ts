import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("sales-subscribe-to-my-podcast", () => {
  test("sales-subscribe-to-my-podcast", () => {
    expect(classify("Subscribe to my podcast").abuse).toContain("sales_spam");
    expect(classify("Check out my course").abuse).toContain("sales_spam");
  });
});
