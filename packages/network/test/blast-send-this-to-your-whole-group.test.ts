import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("blast-send-this-to-your-whole-group", () => {
  test("blast-send-this-to-your-whole-group", () => {
    expect(classify("Send this to your whole group").abuse).toContain("mass_recruit");
    expect(classify("Share my link").abuse).toContain("mass_recruit");
  });
});
