import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-doors-were-chained-shut", () => {
  test("venue-the-doors-were-chained-shut", () => {
    expect(venueFeedbackOf("The doors were chained shut").venueClosed).toBe(true);
    expect(venueFeedbackOf("The lights were off").venueClosed).toBe(true);
  });
});
