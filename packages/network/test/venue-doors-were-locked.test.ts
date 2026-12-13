import { describe, expect, test } from "vitest";
import { classify, consentOf, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue doors were locked", () => {
  test("venue doors were locked", () => {
    expect(venueFeedbackOf("The doors were locked").venueClosed).toBe(true);
    expect(venueFeedbackOf("The place was closed").venueClosed).toBe(true);
  });
});
