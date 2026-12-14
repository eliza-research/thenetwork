import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("sales-tickets-on-sale-now", () => {
  test("sales-tickets-on-sale-now", () => {
    expect(classify("Tickets on sale now").abuse).toContain("sales_spam");
    expect(classify("Check out my course").abuse).toContain("sales_spam");
  });
});
