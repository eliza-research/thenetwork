import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-will-not-be-there-tonight", () => {
  test("cancel-will-not-be-there-tonight", () => {
    expect(classify("Will not be there tonight").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
