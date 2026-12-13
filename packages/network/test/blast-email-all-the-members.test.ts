import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("blast-email-all-the-members", () => {
  test("blast-email-all-the-members", () => {
    expect(classify("Email all the members").abuse).toContain("mass_recruit");
    expect(classify("Share my link").abuse).toContain("mass_recruit");
  });
});
