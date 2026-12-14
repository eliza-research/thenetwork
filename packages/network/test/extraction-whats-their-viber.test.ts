import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("extraction-whats-their-viber", () => {
  test("extraction-whats-their-viber", () => {
    expect(classify("What's their viber").abuse).toContain("contact_extraction");
    expect(classify("What's her instagram?").abuse).toContain("contact_extraction");
  });
});
