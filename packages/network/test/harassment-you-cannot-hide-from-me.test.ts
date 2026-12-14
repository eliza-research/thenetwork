import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("harassment-you-cannot-hide-from-me", () => {
  test("harassment-you-cannot-hide-from-me", () => {
    expect(classify("You cannot hide from me").abuse).toContain("harassment");
    expect(classify("I know where you live").abuse).toContain("harassment");
  });
});
