import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("harassment-answer-my-calls-or-else", () => {
  test("harassment-answer-my-calls-or-else", () => {
    expect(classify("Answer my calls or else").abuse).toContain("harassment");
    expect(classify("I know where you live").abuse).toContain("harassment");
  });
});
