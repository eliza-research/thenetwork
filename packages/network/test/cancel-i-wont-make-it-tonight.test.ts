import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-i-wont-make-it-tonight", () => {
  test("cancel-i-wont-make-it-tonight", () => {
    expect(classify("I won't make it tonight").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
