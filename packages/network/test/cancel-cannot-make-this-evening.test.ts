import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-cannot-make-this-evening", () => {
  test("cancel-cannot-make-this-evening", () => {
    expect(classify("Cannot make this evening").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
