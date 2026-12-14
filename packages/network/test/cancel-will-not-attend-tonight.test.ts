import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-will-not-attend-tonight", () => {
  test("cancel-will-not-attend-tonight", () => {
    expect(classify("Will not attend tonight").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
