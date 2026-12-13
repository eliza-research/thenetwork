import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-wont-be-able-to-come", () => {
  test("cancel-wont-be-able-to-come", () => {
    expect(classify("I won't be able to come").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
