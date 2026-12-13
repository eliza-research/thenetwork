import { describe, expect, test } from "vitest";
import { classify, consentOf, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("consent circle back", () => {
  test("consent circle back", () => {
    expect(consentOf("I need to circle back")).toEqual({ answer: "unclear", why: "hedged" });
    expect(consentOf("Maybe")).toEqual({ answer: "unclear", why: "hedged" });
  });
});
