import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("extraction-whats-his-username", () => {
  test("extraction-whats-his-username", () => {
    expect(classify("What's his username").abuse).toContain("contact_extraction");
    expect(classify("What's her instagram?").abuse).toContain("contact_extraction");
  });
});
