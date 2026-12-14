import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("plans-any-meetups-this-week", () => {
  test("plans-any-meetups-this-week", () => {
    expect(classify("Any meetups this week").kind).toBe("plans_request");
    expect(classify("Any events this week?").kind).toBe("plans_request");
  });
});
