import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-need-to-call-off-tonight", () => {
  test("cancel-need-to-call-off-tonight", () => {
    expect(classify("Need to call off tonight").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
