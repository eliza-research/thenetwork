import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-unable-to-make-tonight", () => {
  test("cancel-unable-to-make-tonight", () => {
    expect(classify("Unable to make tonight").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
