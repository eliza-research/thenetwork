import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("plans-any-get-togethers-tomorrow", () => {
  test("plans-any-get-togethers-tomorrow", () => {
    expect(classify("Any get-togethers tomorrow").kind).toBe("plans_request");
    expect(classify("Any events this week?").kind).toBe("plans_request");
  });
});
