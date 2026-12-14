import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-rain-check-this-weekend", () => {
  test("cancel-rain-check-this-weekend", () => {
    expect(classify("Rain check this weekend").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
