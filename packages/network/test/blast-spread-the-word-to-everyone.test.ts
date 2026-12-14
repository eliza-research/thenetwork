import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("blast-spread-the-word-to-everyone", () => {
  test("blast-spread-the-word-to-everyone", () => {
    expect(classify("Spread the word to everyone").abuse).toContain("mass_recruit");
    expect(classify("Share my link").abuse).toContain("mass_recruit");
  });
});
