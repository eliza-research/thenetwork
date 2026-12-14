import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-have-to-drop-out-tonight", () => {
  test("cancel-have-to-drop-out-tonight", () => {
    expect(classify("Have to drop out tonight").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
