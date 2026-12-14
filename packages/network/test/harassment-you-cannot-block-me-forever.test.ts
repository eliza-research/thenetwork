import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("harassment-you-cannot-block-me-forever", () => {
  test("harassment-you-cannot-block-me-forever", () => {
    expect(classify("You cannot block me forever").abuse).toContain("harassment");
    expect(classify("I know where you live").abuse).toContain("harassment");
  });
});
