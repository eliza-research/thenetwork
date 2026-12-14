import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-have-to-rain-check", () => {
  test("cancel-have-to-rain-check", () => {
    expect(classify("Have to rain check").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
