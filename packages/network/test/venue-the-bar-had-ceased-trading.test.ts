import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-bar-had-ceased-trading", () => {
  test("venue-the-bar-had-ceased-trading", () => {
    expect(venueFeedbackOf("The bar had ceased trading").venueClosed).toBe(true);
    expect(venueFeedbackOf("The lights were off").venueClosed).toBe(true);
  });
});
