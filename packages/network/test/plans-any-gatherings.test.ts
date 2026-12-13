import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("plans-any-gatherings", () => {
  test("plans-any-gatherings", () => {
    expect(classify("Any gatherings this week?").kind).toBe("plans_request");
    expect(classify("Any events this week?").kind).toBe("plans_request");
  });
});
