import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("plans-any-picnics-tomorrow", () => {
  test("plans-any-picnics-tomorrow", () => {
    expect(classify("Any picnics tomorrow").kind).toBe("plans_request");
    expect(classify("Any events this week?").kind).toBe("plans_request");
  });
});
