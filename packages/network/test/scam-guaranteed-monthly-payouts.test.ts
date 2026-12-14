import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("scam-guaranteed-monthly-payouts", () => {
  test("scam-guaranteed-monthly-payouts", () => {
    expect(classify("Guaranteed monthly payouts").abuse).toContain("scam_money");
    expect(classify("Guaranteed returns").abuse).toContain("scam_money");
  });
});
