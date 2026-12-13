import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("scam-crypto-giveaway", () => {
  test("scam-crypto-giveaway", () => {
    expect(classify("Join my crypto giveaway").abuse).toContain("scam_money");
    expect(classify("Guaranteed returns").abuse).toContain("scam_money");
  });
});
