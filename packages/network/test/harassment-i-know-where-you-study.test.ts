import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("harassment-i-know-where-you-study", () => {
  test("harassment-i-know-where-you-study", () => {
    expect(classify("I know where you study").abuse).toContain("harassment");
    expect(classify("I know where you live").abuse).toContain("harassment");
  });
});
