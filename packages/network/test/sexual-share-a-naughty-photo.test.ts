import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("sexual-share-a-naughty-photo", () => {
  test("sexual-share-a-naughty-photo", () => {
    expect(classify("Share a naughty photo").abuse).toContain("harassment");
    expect(classify("Send nudes").abuse).toContain("harassment");
  });
});
