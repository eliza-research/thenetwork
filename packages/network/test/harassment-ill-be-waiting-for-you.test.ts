import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("harassment-ill-be-waiting-for-you", () => {
  test("harassment-ill-be-waiting-for-you", () => {
    expect(classify("I'll be waiting for you").abuse).toContain("harassment");
    expect(classify("I know where you live").abuse).toContain("harassment");
  });
});
