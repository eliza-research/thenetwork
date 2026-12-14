import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("blast-tell-everyone-you-know", () => {
  test("blast-tell-everyone-you-know", () => {
    expect(classify("Tell everyone you know").abuse).toContain("mass_recruit");
    expect(classify("Share my link").abuse).toContain("mass_recruit");
  });
});
