import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("plans-any-dinners-tonight", () => {
  test("plans-any-dinners-tonight", () => {
    expect(classify("Any dinners tonight").kind).toBe("plans_request");
    expect(classify("Any events this week?").kind).toBe("plans_request");
  });
});
