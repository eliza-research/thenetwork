import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("harassment-you-cant-ignore-me", () => {
  test("harassment-you-cant-ignore-me", () => {
    expect(classify("You can't ignore me").abuse).toContain("harassment");
    expect(classify("I know where you live").abuse).toContain("harassment");
  });
});
