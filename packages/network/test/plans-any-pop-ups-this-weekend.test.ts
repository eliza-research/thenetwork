import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("plans-any-pop-ups-this-weekend", () => {
  test("plans-any-pop-ups-this-weekend", () => {
    expect(classify("Any pop-ups this weekend").kind).toBe("plans_request");
    expect(classify("Any events this week?").kind).toBe("plans_request");
  });
});
