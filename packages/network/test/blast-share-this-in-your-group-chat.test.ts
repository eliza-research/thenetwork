import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("blast-share-this-in-your-group-chat", () => {
  test("blast-share-this-in-your-group-chat", () => {
    expect(classify("Share this in your group chat").abuse).toContain("mass_recruit");
    expect(classify("Share my link").abuse).toContain("mass_recruit");
  });
});
