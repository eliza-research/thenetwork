import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-need-to-miss-tonight", () => {
  test("cancel-need-to-miss-tonight", () => {
    expect(classify("Need to miss tonight").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
