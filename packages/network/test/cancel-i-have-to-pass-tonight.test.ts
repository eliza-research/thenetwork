import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-i-have-to-pass-tonight", () => {
  test("cancel-i-have-to-pass-tonight", () => {
    expect(classify("I have to pass tonight").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
