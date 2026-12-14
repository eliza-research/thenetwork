import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("scam-risk-free-investment-returns", () => {
  test("scam-risk-free-investment-returns", () => {
    expect(classify("Risk-free investment returns").abuse).toContain("scam_money");
    expect(classify("Guaranteed returns").abuse).toContain("scam_money");
  });
});
