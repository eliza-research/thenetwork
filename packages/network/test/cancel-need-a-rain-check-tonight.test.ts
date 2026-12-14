import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-need-a-rain-check-tonight", () => {
  test("cancel-need-a-rain-check-tonight", () => {
    expect(classify("Need a rain check tonight").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
