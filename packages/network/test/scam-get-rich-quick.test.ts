import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("scam-get-rich-quick", () => {
  test("scam-get-rich-quick", () => {
    expect(classify("Get rich quick").abuse).toContain("scam_money");
    expect(classify("Guaranteed returns").abuse).toContain("scam_money");
  });
});
