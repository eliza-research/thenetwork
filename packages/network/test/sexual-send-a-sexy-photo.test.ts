import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("sexual-send-a-sexy-photo", () => {
  test("sexual-send-a-sexy-photo", () => {
    expect(classify("Send a sexy photo").abuse).toContain("harassment");
    expect(classify("Send nudes").abuse).toContain("harassment");
  });
});
