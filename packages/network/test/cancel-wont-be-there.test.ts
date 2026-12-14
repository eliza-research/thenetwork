import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("cancel-wont-be-there", () => {
  test("cancel-wont-be-there", () => {
    expect(classify("I won't be there").kind).toBe("cancel");
    expect(classify("I can't come").kind).toBe("cancel");
  });
});
