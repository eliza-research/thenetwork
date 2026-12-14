import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-have-to-withdraw-tonight", () => {
  test("cancel-have-to-withdraw-tonight", () => {
    expect(classify("Have to withdraw tonight").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
