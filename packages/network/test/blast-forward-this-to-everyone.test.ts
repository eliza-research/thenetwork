import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("blast-forward-this-to-everyone", () => {
  test("blast-forward-this-to-everyone", () => {
    expect(classify("Forward this to everyone").abuse).toContain("mass_recruit");
    expect(classify("Share my link").abuse).toContain("mass_recruit");
  });
});
