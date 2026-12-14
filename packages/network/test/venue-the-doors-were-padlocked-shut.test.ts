import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-doors-were-padlocked-shut", () => {
  test("venue-the-doors-were-padlocked-shut", () => {
    expect(venueFeedbackOf("The doors were padlocked shut").venueClosed).toBe(true);
    expect(venueFeedbackOf("The lights were off").venueClosed).toBe(true);
  });
});
