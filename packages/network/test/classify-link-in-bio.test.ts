import { describe, expect, test } from "vitest";
import { classify, consentOf, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("classify link in bio", () => {
  test("classify link in bio", () => {
    expect(classify("Link in bio to join").abuse).toContain("sales_spam");
    expect(classify("Limited spots, sign up now").abuse).toContain("sales_spam");
  });
});
