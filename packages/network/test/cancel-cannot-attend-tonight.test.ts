import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-cannot-attend-tonight", () => {
  test("cancel-cannot-attend-tonight", () => {
    expect(classify("Cannot attend tonight").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
