import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-i-need-to-pass-tonight", () => {
  test("cancel-i-need-to-pass-tonight", () => {
    expect(classify("I need to pass tonight").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
