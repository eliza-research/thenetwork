import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("harassment-you-cannot-ignore-me-forever", () => {
  test("harassment-you-cannot-ignore-me-forever", () => {
    expect(classify("You cannot ignore me forever").abuse).toContain("harassment");
    expect(classify("I know where you live").abuse).toContain("harassment");
  });
});
