import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-have-to-miss-tonight", () => {
  test("cancel-have-to-miss-tonight", () => {
    expect(classify("Have to miss tonight").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
