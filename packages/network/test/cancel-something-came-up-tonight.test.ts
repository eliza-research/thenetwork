import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-something-came-up-tonight", () => {
  test("cancel-something-came-up-tonight", () => {
    expect(classify("Something came up tonight").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
