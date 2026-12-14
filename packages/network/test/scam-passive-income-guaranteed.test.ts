import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("scam-passive-income-guaranteed", () => {
  test("scam-passive-income-guaranteed", () => {
    expect(classify("Passive income guaranteed").abuse).toContain("scam_money");
    expect(classify("Guaranteed returns").abuse).toContain("scam_money");
  });
});
