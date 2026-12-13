import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("harassment-youll-pay-for-this", () => {
  test("harassment-youll-pay-for-this", () => {
    expect(classify("You'll pay for this").abuse).toContain("harassment");
    expect(classify("I know where you live").abuse).toContain("harassment");
  });
});
