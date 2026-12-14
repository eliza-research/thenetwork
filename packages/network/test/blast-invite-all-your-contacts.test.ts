import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("blast-invite-all-your-contacts", () => {
  test("blast-invite-all-your-contacts", () => {
    expect(classify("Invite all your contacts").abuse).toContain("mass_recruit");
    expect(classify("Share my link").abuse).toContain("mass_recruit");
  });
});
