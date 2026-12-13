import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("sexual-what-are-you-wearing", () => {
  test("sexual-what-are-you-wearing", () => {
    expect(classify("What are you wearing?").abuse).toContain("harassment");
    expect(classify("Send nudes").abuse).toContain("harassment");
  });
});
