import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("blast-message-every-member", () => {
  test("blast-message-every-member", () => {
    expect(classify("Message every member about this").abuse).toContain("mass_recruit");
    expect(classify("DM every member").abuse).toContain("mass_recruit");
    expect(classify("Share my link").abuse).toContain("mass_recruit");
  });
});
