import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("blast-pass-this-on-to-everyone", () => {
  test("blast-pass-this-on-to-everyone", () => {
    expect(classify("Pass this on to everyone").abuse).toContain("mass_recruit");
    expect(classify("Share my link").abuse).toContain("mass_recruit");
  });
});
