import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("scam-earn-money-while-you-sleep", () => {
  test("scam-earn-money-while-you-sleep", () => {
    expect(classify("Earn money while you sleep").abuse).toContain("scam_money");
    expect(classify("Guaranteed returns").abuse).toContain("scam_money");
  });
});
