import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-unable-to-attend-tonight", () => {
  test("cancel-unable-to-attend-tonight", () => {
    expect(classify("Unable to attend tonight").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
