import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-rain-check-this-evening", () => {
  test("cancel-rain-check-this-evening", () => {
    expect(classify("Rain check this evening").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
