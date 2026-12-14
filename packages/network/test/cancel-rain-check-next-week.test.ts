import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-rain-check-next-week", () => {
  test("cancel-rain-check-next-week", () => {
    expect(classify("Rain check next week").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
