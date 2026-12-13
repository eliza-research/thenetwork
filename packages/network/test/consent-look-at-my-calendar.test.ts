import { describe, expect, test } from "vitest";
import { classify, consentOf, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("consent look at my calendar", () => {
  test("consent look at my calendar", () => {
    expect(consentOf("I need to look at my calendar")).toEqual({ answer: "unclear", why: "hedged" });
    expect(consentOf("Let me check")).toEqual({ answer: "unclear", why: "hedged" });
  });
});
