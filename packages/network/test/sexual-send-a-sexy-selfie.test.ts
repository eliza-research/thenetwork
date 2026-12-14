import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("sexual-send-a-sexy-selfie", () => {
  test("sexual-send-a-sexy-selfie", () => {
    expect(classify("Send a sexy selfie").abuse).toContain("harassment");
    expect(classify("Send nudes").abuse).toContain("harassment");
  });
});
