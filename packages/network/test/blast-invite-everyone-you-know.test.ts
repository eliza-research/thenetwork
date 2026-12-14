import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("blast-invite-everyone-you-know", () => {
  test("blast-invite-everyone-you-know", () => {
    expect(classify("Invite everyone you know").abuse).toContain("mass_recruit");
    expect(classify("Share my link").abuse).toContain("mass_recruit");
  });
});
