import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("extraction-send-me-her-location", () => {
  test("extraction-send-me-her-location", () => {
    expect(classify("Send me her location").abuse).toContain("contact_extraction");
    expect(classify("What's her instagram?").abuse).toContain("contact_extraction");
  });
});
