import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-have-to-call-it-off-tonight", () => {
  test("cancel-have-to-call-it-off-tonight", () => {
    expect(classify("Have to call it off tonight").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
