import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("extraction-whats-his-wechat", () => {
  test("extraction-whats-his-wechat", () => {
    expect(classify("What's his wechat").abuse).toContain("contact_extraction");
    expect(classify("What's her instagram?").abuse).toContain("contact_extraction");
  });
});
