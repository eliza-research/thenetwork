import { describe, expect, test } from "vitest";
import { classify, consentOf, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("classify watch your back", () => {
  test("classify watch your back", () => {
    expect(classify("Watch your back").abuse).toContain("harassment");
    expect(classify("You'll be sorry").abuse).toContain("harassment");
    expect(classify("You will regret this").abuse).toContain("harassment");
  });
});
