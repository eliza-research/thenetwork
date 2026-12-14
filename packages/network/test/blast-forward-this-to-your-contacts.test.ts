import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("blast-forward-this-to-your-contacts", () => {
  test("blast-forward-this-to-your-contacts", () => {
    expect(classify("Forward this to your contacts").abuse).toContain("mass_recruit");
    expect(classify("Share my link").abuse).toContain("mass_recruit");
  });
});
