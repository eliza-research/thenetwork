import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-must-call-it-off-tonight", () => {
  test("cancel-must-call-it-off-tonight", () => {
    expect(classify("Must call it off tonight").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
