import { describe, expect, test } from "vitest";
import { classify, consentOf, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("classify whats her discord", () => {
  test("classify whats her discord", () => {
    expect(classify("What's her discord?").abuse).toContain("contact_extraction");
    expect(classify("What's her number?").abuse).toContain("contact_extraction");
  });
});
