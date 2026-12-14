import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("scam-risk-free-profits", () => {
  test("scam-risk-free-profits", () => {
    expect(classify("Risk-free profits").abuse).toContain("scam_money");
    expect(classify("Guaranteed returns").abuse).toContain("scam_money");
  });
});
