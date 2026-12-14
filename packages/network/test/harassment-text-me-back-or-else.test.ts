import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("harassment-text-me-back-or-else", () => {
  test("harassment-text-me-back-or-else", () => {
    expect(classify("Text me back or else").abuse).toContain("harassment");
    expect(classify("I know where you live").abuse).toContain("harassment");
  });
});
