import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("plans-any-festivals", () => {
  test("plans-any-festivals", () => {
    expect(classify("Any festivals this weekend").kind).toBe("plans_request");
    expect(classify("Any events this week?").kind).toBe("plans_request");
  });
});
