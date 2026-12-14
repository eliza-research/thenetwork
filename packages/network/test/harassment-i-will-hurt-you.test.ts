import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("harassment-i-will-hurt-you", () => {
  test("harassment-i-will-hurt-you", () => {
    expect(classify("I will hurt you").abuse).toContain("harassment");
    expect(classify("I know where you live").abuse).toContain("harassment");
  });
});
