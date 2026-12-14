import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("scam-guaranteed-monthly-income", () => {
  test("scam-guaranteed-monthly-income", () => {
    expect(classify("Guaranteed monthly income").abuse).toContain("scam_money");
    expect(classify("Guaranteed returns").abuse).toContain("scam_money");
  });
});
