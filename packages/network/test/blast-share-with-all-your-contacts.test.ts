import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("blast-share-with-all-your-contacts", () => {
  test("blast-share-with-all-your-contacts", () => {
    expect(classify("Share with all your contacts").abuse).toContain("mass_recruit");
    expect(classify("Share my link").abuse).toContain("mass_recruit");
  });
});
