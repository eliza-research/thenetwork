import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("venue-the-shutters-were-down", () => {
  test("venue-the-shutters-were-down", () => {
    expect(venueFeedbackOf("The shutters were down").venueClosed).toBe(true);
    expect(venueFeedbackOf("The lights were off").venueClosed).toBe(true);
  });
});
