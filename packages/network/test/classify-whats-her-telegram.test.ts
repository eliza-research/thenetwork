import { describe, expect, test } from "vitest";
import { classify, consentOf, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("classify whats her telegram", () => {
  test("classify whats her telegram", () => {
    expect(classify("What's her telegram?").abuse).toContain("contact_extraction");
    expect(classify("What's his signal?").abuse).toContain("contact_extraction");
    expect(classify("What's her number?").abuse).toContain("contact_extraction");
  });
});
