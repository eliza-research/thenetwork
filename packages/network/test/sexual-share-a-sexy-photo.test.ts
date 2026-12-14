import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("sexual-share-a-sexy-photo", () => {
  test("sexual-share-a-sexy-photo", () => {
    expect(classify("Share a sexy photo").abuse).toContain("harassment");
    expect(classify("Send nudes").abuse).toContain("harassment");
  });
});
