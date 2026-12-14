import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("harassment-i-will-keep-texting-you", () => {
  test("harassment-i-will-keep-texting-you", () => {
    expect(classify("I will keep texting you").abuse).toContain("harassment");
    expect(classify("I know where you live").abuse).toContain("harassment");
  });
});
