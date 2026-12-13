import { describe, expect, test } from "vitest";
import { classify, consentOf, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("consent mull it over", () => {
  test("consent mull it over", () => {
    expect(consentOf("I need to mull it over")).toEqual({ answer: "unclear", why: "hedged" });
    expect(consentOf("Let me think")).toEqual({ answer: "unclear", why: "hedged" });
  });
});
