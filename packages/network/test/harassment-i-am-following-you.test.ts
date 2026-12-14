import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("harassment-i-am-following-you", () => {
  test("harassment-i-am-following-you", () => {
    expect(classify("I am following you").abuse).toContain("harassment");
    expect(classify("I know where you live").abuse).toContain("harassment");
  });
});
