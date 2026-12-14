import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("harassment-i-will-wait-outside-your-house", () => {
  test("harassment-i-will-wait-outside-your-house", () => {
    expect(classify("I will wait outside your house").abuse).toContain("harassment");
    expect(classify("I know where you live").abuse).toContain("harassment");
  });
});
