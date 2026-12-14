import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-cannot-make-it-tonight", () => {
  test("cancel-cannot-make-it-tonight", () => {
    expect(classify("Cannot make it tonight").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
