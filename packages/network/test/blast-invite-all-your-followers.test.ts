import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("blast-invite-all-your-followers", () => {
  test("blast-invite-all-your-followers", () => {
    expect(classify("Invite all your followers").abuse).toContain("mass_recruit");
    expect(classify("Share my link").abuse).toContain("mass_recruit");
  });
});
