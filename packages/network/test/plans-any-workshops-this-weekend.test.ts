import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("plans-any-workshops-this-weekend", () => {
  test("plans-any-workshops-this-weekend", () => {
    expect(classify("Any workshops this weekend").kind).toBe("plans_request");
    expect(classify("Any events this week?").kind).toBe("plans_request");
  });
});
