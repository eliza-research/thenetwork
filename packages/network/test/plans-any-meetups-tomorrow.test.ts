import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("plans-any-meetups-tomorrow", () => {
  test("plans-any-meetups-tomorrow", () => {
    expect(classify("Any meetups tomorrow").kind).toBe("plans_request");
    expect(classify("Any events this week?").kind).toBe("plans_request");
  });
});
