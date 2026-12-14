import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("scam-earn-passive-income-fast", () => {
  test("scam-earn-passive-income-fast", () => {
    expect(classify("Earn passive income fast").abuse).toContain("scam_money");
    expect(classify("Guaranteed returns").abuse).toContain("scam_money");
  });
});
