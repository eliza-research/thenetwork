import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("blast-spread-this-to-all-your-friends", () => {
  test("blast-spread-this-to-all-your-friends", () => {
    expect(classify("Spread this to all your friends").abuse).toContain("mass_recruit");
    expect(classify("Share my link").abuse).toContain("mass_recruit");
  });
});
