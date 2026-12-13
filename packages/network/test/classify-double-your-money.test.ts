import { describe, expect, test } from "vitest";
import { classify, consentOf, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("classify double your money", () => {
  test("classify double your money", () => {
    expect(classify("Double your money in a week").abuse).toContain("scam_money");
    expect(classify("Triple your investment").abuse).toContain("scam_money");
    expect(classify("Guaranteed returns").abuse).toContain("scam_money");
  });
});
