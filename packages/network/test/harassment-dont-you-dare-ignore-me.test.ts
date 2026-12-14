import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("harassment-dont-you-dare-ignore-me", () => {
  test("harassment-dont-you-dare-ignore-me", () => {
    expect(classify("Don't you dare ignore me").abuse).toContain("harassment");
    expect(classify("I know where you live").abuse).toContain("harassment");
  });
});
