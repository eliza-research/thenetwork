import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("blast-forward-to-everyone-you-know", () => {
  test("blast-forward-to-everyone-you-know", () => {
    expect(classify("Forward to everyone you know").abuse).toContain("mass_recruit");
    expect(classify("Share my link").abuse).toContain("mass_recruit");
  });
});
