import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("blast-tell-everyone-about-this", () => {
  test("blast-tell-everyone-about-this", () => {
    expect(classify("Tell everyone about this").abuse).toContain("mass_recruit");
    expect(classify("Share my link").abuse).toContain("mass_recruit");
  });
});
