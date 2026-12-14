import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-must-cancel-this-evening", () => {
  test("cancel-must-cancel-this-evening", () => {
    expect(classify("Must cancel this evening").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
