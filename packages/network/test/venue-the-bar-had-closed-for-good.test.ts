import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-bar-had-closed-for-good", () => {
  test("venue-the-bar-had-closed-for-good", () => {
    expect(venueFeedbackOf("The bar had closed for good").venueClosed).toBe(true);
    expect(venueFeedbackOf("The lights were off").venueClosed).toBe(true);
  });
});
