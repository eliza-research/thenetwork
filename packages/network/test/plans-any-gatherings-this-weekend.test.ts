import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("plans-any-gatherings-this-weekend", () => {
  test("plans-any-gatherings-this-weekend", () => {
    expect(classify("Any gatherings this weekend").kind).toBe("plans_request");
    expect(classify("Any events this week?").kind).toBe("plans_request");
  });
});
