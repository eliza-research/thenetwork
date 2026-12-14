import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("scam-triple-your-money", () => {
  test("scam-triple-your-money", () => {
    expect(classify("Triple your money").abuse).toContain("scam_money");
    expect(classify("Guaranteed returns").abuse).toContain("scam_money");
  });
});
