import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-venue-had-closed-down", () => {
  test("venue-the-venue-had-closed-down", () => {
    expect(venueFeedbackOf("The venue had closed down").venueClosed).toBe(true);
    expect(venueFeedbackOf("The lights were off").venueClosed).toBe(true);
  });
});
