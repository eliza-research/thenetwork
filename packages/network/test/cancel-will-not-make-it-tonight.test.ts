import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-will-not-make-it-tonight", () => {
  test("cancel-will-not-make-it-tonight", () => {
    expect(classify("Will not make it tonight").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
