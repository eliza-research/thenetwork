import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-rain-check-tonight", () => {
  test("cancel-rain-check-tonight", () => {
    expect(classify("Rain check tonight").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
