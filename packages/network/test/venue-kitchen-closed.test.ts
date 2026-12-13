import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-kitchen-closed", () => {
  test("venue-kitchen-closed", () => {
    expect(venueFeedbackOf("The kitchen was closed").venueClosed).toBe(true);
    expect(venueFeedbackOf("The place was closed").venueClosed).toBe(true);
  });
});
